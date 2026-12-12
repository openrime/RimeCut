import type { EditorCore } from "@/core";
import { TICKS_PER_SECOND } from "@/lib/wasm";
import { clampRetimeRate, shouldMaintainPitch } from "@/lib/retime/rate";
import type { MediaAsset } from "@/lib/media/types";
import type { AudioClipSource } from "@/lib/media/audio";
import { createAudioContext, collectAudioClips } from "@/lib/media/audio";
import {
	buildAudioGainAutomation,
	hasAnimatedVolume,
} from "@/lib/timeline/audio-state";
import { createAudioMasteringChain } from "@/lib/media/audio-mastering";
import {
	getClipTimeAtSourceTime,
	getSourceTimeAtClipTime,
	renderRetimedBuffer,
} from "@/lib/retime";
import {
	ALL_FORMATS,
	AudioBufferSink,
	Input,
	type WrappedAudioBuffer,
} from "mediabunny";
import type {
	AudioSourceContext,
	AudioSourceReplacement,
	MovementRange,
} from "@rimecut/api";
import { resolveMovementParam } from "@/lib/movement/evaluator";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import {
	ensureAssetAudioMetadata,
	mediaAssetLacksAudioMeta,
} from "@/lib/media/audio-metadata-probe";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";

import { AudioOutputMeter } from "@/lib/media/audio-output-meter";

export class AudioManager {
	readonly outputMeter = new AudioOutputMeter();
	private audioContext: AudioContext | null = null;
	private masterGain: GainNode | null = null;
	private playbackStartTime = 0;
	private playbackStartContextTime = 0;
	private scheduleTimer: number | null = null;
	private lookaheadSeconds = 2;
	private scheduleIntervalMs = 500;
	private clips: AudioClipSource[] = [];
	private sinks = new Map<string, AudioBufferSink>();
	private inputs = new Map<string, Input>();
	private activeClipIds = new Set<string>();
	private clipIterators = new Map<
		string,
		AsyncGenerator<WrappedAudioBuffer, void, unknown>
	>();
	private queuedSources = new Set<AudioBufferSourceNode>();
	private preparedClipBuffers = new Map<string, Promise<AudioBuffer | null>>();
	private playbackSessionId = 0;
	private lastIsPlaying = false;
	private lastVolume = 1;
	private playbackLatencyCompensationSeconds = 0;
	private unsubscribers: Array<() => void> = [];
	/**
	 * Signature of the last-observed audio-relevant timeline shape. The
	 * timeline `notify()` fires on ANY element mutation — including
	 * `panorama.pan/tilt/roll`, `transform.scale`, effect params, etc. —
	 * none of which affect the audio graph unless they change the fields
	 * this signature tracks. Diffing here spares us the disposeSinks →
	 * clear-caches → stopPlayback → startPlayback cycle on every slider tick,
	 * which used to steal ~5-50 ms of main thread per drag and starve the
	 * compositor rAF (visible as choppy preview while turning pan/tilt/roll).
	 */
	private lastAudioShapeSignature: string | null = null;
	private reconcileId = 0;

	constructor(private editor: EditorCore) {
		this.lastVolume = this.editor.playback.getVolume();

		this.unsubscribers.push(
			this.editor.playback.subscribe(this.handlePlaybackChange),
			this.editor.timeline.subscribe(this.handleTimelineChange),
			this.editor.media.subscribe(this.handleTimelineChange),
			this.editor.playback.onSeek(this.handleSeek),
		);
	}

	dispose(): void {
		this.stopPlayback();
		this.outputMeter.dispose();
		for (const unsub of this.unsubscribers) {
			unsub();
		}
		this.unsubscribers = [];
		this.disposeSinks();
		this.preparedClipBuffers.clear();
		injectionDispatcher.dispatch("audio.dispose", undefined);
		if (this.audioContext) {
			void this.audioContext.close();
			this.audioContext = null;
			this.masterGain = null;
		}
	}

	private handlePlaybackChange = (): void => {
		const isPlaying = this.editor.playback.getIsPlaying();
		const volume = this.editor.playback.getVolume();

		if (volume !== this.lastVolume) {
			this.lastVolume = volume;
			this.updateGain();
		}

		if (isPlaying !== this.lastIsPlaying) {
			this.lastIsPlaying = isPlaying;
			if (isPlaying) {
				void this.startPlayback({
					time: this.editor.playback.getCurrentTime() / TICKS_PER_SECOND,
				});
			} else {
				this.stopPlayback();
			}
		}
	};

	private handleSeek = (time: number): void => {
		if (this.editor.playback.getIsScrubbing()) {
			this.stopPlayback();
			return;
		}

		if (this.editor.playback.getIsPlaying()) {
			void this.startPlayback({ time: time / TICKS_PER_SECOND });
			return;
		}

		this.stopPlayback();
	};

	private handleTimelineChange = (): void => {
		void this.reconcileTimelineChange();
	};

	private async reconcileTimelineChange(): Promise<void> {
		const id = ++this.reconcileId;
		const nextSignature = await this.computeAudioShapeSignature();
		// Later-arriving mutations have already superseded this reconcile; bail
		// so we don't stomp `lastAudioShapeSignature` out of order.
		if (id !== this.reconcileId) return;
		if (nextSignature === this.lastAudioShapeSignature) return;
		this.lastAudioShapeSignature = nextSignature;

		this.disposeSinks();
		this.preparedClipBuffers.clear();

		if (!this.editor.playback.getIsPlaying()) return;

		void this.startPlayback({
			time: this.editor.playback.getCurrentTime() / TICKS_PER_SECOND,
		});
	}

	/**
	 * Cheap serialisation of "which audio buffers would we build right now".
	 * Includes:
	 * - Every audible clip's identity + timing + retime + volume + mute (host
	 *   fields that actually change the mediabunny decode / gain automation)
	 * - Every plugin `AudioSourceReplacement.cacheKey` for clips claimed by a
	 *   plugin facet (so e.g. panorama.spatialAudio.enabled toggling or
	 *   panorama.pan changing under an ambisonic-active clip properly
	 *   invalidates)
	 *
	 * Deliberately excludes fields that don't reach the audio graph — the
	 * whole point of this guard.
	 */
	private async computeAudioShapeSignature(): Promise<string> {
		const activeScene = this.editor.scenes.getActiveSceneOrNull();
		// Transient boot states — most notably `ProjectManager.loadProject`
		// notifying subscribers via `media.clearAllAssets()` BEFORE
		// `scenes.initializeScenes()` runs — leave us with no active scene.
		// Skip; the next notify (after scenes init) will reconcile correctly.
		if (!activeScene) return "";
		const tracks = activeScene.tracks;
		const mediaAssets = this.editor.media.getAssets();
		const clips = await collectAudioClips({ tracks, mediaAssets });
		const audioContext = this.audioContext;
		const targetSampleRate = audioContext?.sampleRate ?? 0;

		const parts: string[] = [];
		for (const clip of clips) {
			const pluginKey = this.probePluginCacheKey({
				clip,
				targetSampleRate,
			});
			parts.push(
				[
					clip.id,
					clip.sourceKey,
					clip.startTime,
					clip.duration,
					clip.trimStart,
					clip.trimEnd,
					clip.muted ? 1 : 0,
					clip.volume,
					JSON.stringify(clip.retime ?? null),
					pluginKey ?? "",
				].join("|"),
			);
		}
		return parts.join(";");
	}

	private probePluginCacheKey({
		clip,
		targetSampleRate,
	}: {
		clip: AudioClipSource;
		targetSampleRate: number;
	}): string | undefined {
		if (targetSampleRate === 0) {
			logProbeSkip({
				clipId: clip.id,
				reason:
					"audioContext not yet initialised (press space to start playback)",
			});
			return undefined;
		}
		if (!injectionDispatcher.has("audio.source")) {
			logProbeSkip({
				clipId: clip.id,
				reason: "no plugin registered audio.source handler",
			});
			return undefined;
		}
		const mediaAsset =
			this.editor.media.getAssets().find((a) => a.id === clip.sourceKey) ??
			null;

		this.kickAudioMetadataProbeIfNeeded({ mediaAsset, clip });

		const ctx: AudioSourceContext = {
			element: clip.timelineElement,
			mediaAsset: mediaAsset as unknown as Record<string, unknown> | null,
			source: clip.source,
			targetSampleRate,
			clipTimeAtSource: (sourceTicks) =>
				getClipTimeAtSourceTime({
					sourceTime: sourceTicks - clip.timelineElement.trimStart,
					sourceStart: clip.timelineElement.trimStart,
					retime: clip.retime,
				}),
			retimeAudioBuffer: async (sourceBuffer, range) => {
				const context = this.ensureAudioContext();
				if (!context)
					throw new Error("Audio context is unavailable for retiming");
				return renderRetimedBuffer({
					audioContext: context,
					sourceBuffer,
					trimStart: clip.trimStart,
					clipDuration: range?.clipDuration ?? clip.duration,
					retime: clip.retime,
					maintainPitch: clip.retime?.maintainPitch === true,
					clipStart: range?.clipStart ?? 0,
					sourceBufferStart: range?.sourceBufferStart ?? 0,
				});
			},
			resolveParam: (propertyPath, localTime, fallback) => {
				const movements =
					"movements" in clip.timelineElement
						? (clip.timelineElement.movements as MovementRange[])
						: undefined;
				return resolveMovementParam({
					movements,
					animations: clip.timelineElement.animations,
					propertyPath,
					localTime,
					fallbackValue: fallback,
				});
			},
		};
		for (const replacement of injectionDispatcher.dispatch(
			"audio.source",
			ctx,
		)) {
			if (replacement) return replacement.cacheKey;
		}
		return undefined;
	}

	/**
	 * Fire-and-forget audio metadata probe: if this asset has no
	 * `audio.channels`/`audio.sampleRate` yet, kick off mediabunny to read
	 * the primary audio track once. On completion we mutate the asset in
	 * place and re-notify — the next reconcile sees the populated field
	 * and plugin facets (spatial audio, procedural TTS, ...) can make
	 * per-track decisions.
	 *
	 * Idempotent per asset id (the shared probe cache in
	 * `lib/media/audio-metadata-probe` dedupes concurrent and completed
	 * probes). Must be
	 * called from every entry point that dispatches to the audio source handler
	 * — plugin probes happen from three places (reconcile signature,
	 * prepared-buffer resolution, export path), and skipping the probe on any
	 * of them means the handler can never observe `channels`.
	 */
	private kickAudioMetadataProbeIfNeeded({
		mediaAsset,
		clip,
	}: {
		mediaAsset: MediaAsset | null;
		clip: AudioClipSource;
	}): void {
		if (!mediaAsset) {
			logProbeSkip({
				clipId: clip.id,
				reason: `no mediaAsset for sourceKey=${clip.sourceKey}`,
			});
			return;
		}
		const lacks = mediaAssetLacksAudioMeta(mediaAsset);
		logProbeSkip({
			clipId: clip.id,
			reason: `mediaAsset present, lacksAudioMeta=${lacks}, asset.audio=${JSON.stringify((mediaAsset as Record<string, unknown>).audio ?? null)}`,
		});
		if (lacks) {
			void this.ensureAudioMetadata({ asset: mediaAsset, clip });
		}
	}

	private ensureAudioMetadata({
		asset,
		clip,
	}: {
		asset: MediaAsset;
		clip: AudioClipSource;
	}): Promise<void> {
		console.log(
			`[audio-manager] starting audio metadata probe for asset=${asset.id} source=${clip.source.kind}`,
		);
		return ensureAssetAudioMetadata(asset)
			.then((meta) => {
				if (!meta) {
					console.warn(
						`[audio-manager] audio metadata probe returned null for asset=${asset.id} (no audio track)`,
					);
					return;
				}
				// Immutable replacement. `useEditor` does a shallow-equal check
				// on selector results, so an in-place mutation of the asset
				// object (same array slot, same reference) is invisible to
				// subscribers even though `setAssets` fires. Swapping in a
				// fresh object at the same slot makes every downstream
				// `useEditor((e) => e.media.getAssets())` see a real diff and
				// re-render — critical for plugin panels (e.g. panorama tab's
				// Ambisonics gating) that read `mediaAsset.audio.channels`.
				//
				// If the asset was removed while probe was in flight, the
				// `.map` predicate simply never matches and the setAssets call
				// is a harmless no-op.
				const nextAssets = this.editor.media
					.getAssets()
					.map((a) => (a.id === asset.id ? { ...a, audio: meta } : a));
				this.editor.media.setAssets({ assets: nextAssets });
				console.log(
					`[audio-manager] probed audio metadata for asset=${asset.id}`,
					meta,
				);
			})
			.catch((error: unknown) => {
				// Transient probe failure — the shared cache entry is dropped,
				// so a later reconcile retries. Never report it as "no audio".
				console.debug(
					`[audio-manager] audio metadata probe deferred for asset=${asset.id}`,
					error,
				);
			});
	}

	private ensureAudioContext(): AudioContext | null {
		if (this.audioContext) return this.audioContext;
		if (typeof window === "undefined") return null;

		this.audioContext = createAudioContext();
		const { input, output } = createAudioMasteringChain({
			audioContext: this.audioContext,
			destination: this.audioContext.destination,
		});
		this.outputMeter.bind(this.audioContext, output);
		this.masterGain = input;
		this.masterGain.gain.value = this.lastVolume;
		return this.audioContext;
	}

	private updateGain(): void {
		if (!this.masterGain) return;
		this.masterGain.gain.value = this.lastVolume;
	}

	private getPlaybackTime(): number {
		if (!this.audioContext) return this.playbackStartTime;
		const elapsed =
			this.audioContext.currentTime - this.playbackStartContextTime;
		return this.playbackStartTime + elapsed;
	}

	private async startPlayback({ time }: { time: number }): Promise<void> {
		const audioContext = this.ensureAudioContext();
		if (!audioContext) return;

		this.stopPlayback();
		this.playbackSessionId++;
		this.playbackLatencyCompensationSeconds = 0;

		const tracks = this.editor.scenes.getActiveScene().tracks;
		const mediaAssets = this.editor.media.getAssets();
		const duration = this.editor.timeline.getTotalDuration();

		if (duration <= 0) return;

		if (audioContext.state === "suspended") {
			await audioContext.resume();
		}

		this.clips = await collectAudioClips({ tracks, mediaAssets });
		if (!this.editor.playback.getIsPlaying()) return;

		this.playbackStartTime = time;
		this.playbackStartContextTime = audioContext.currentTime;

		this.scheduleUpcomingClips();

		if (typeof window !== "undefined") {
			this.scheduleTimer = window.setInterval(() => {
				this.scheduleUpcomingClips();
			}, this.scheduleIntervalMs);
		}
	}

	private scheduleUpcomingClips(): void {
		if (!this.editor.playback.getIsPlaying()) return;

		const currentTime = this.getPlaybackTime();
		const windowEnd = currentTime + this.lookaheadSeconds;

		for (const clip of this.clips) {
			if (clip.muted) continue;
			if (this.activeClipIds.has(clip.id)) continue;

			const clipEnd = clip.startTime + clip.duration;
			if (clipEnd <= currentTime) continue;
			if (clip.startTime > windowEnd) continue;

			this.activeClipIds.add(clip.id);
			if (this.shouldUsePreparedClipBuffer({ clip })) {
				void this.schedulePreparedClip({
					clip,
					startTime: currentTime,
					sessionId: this.playbackSessionId,
				});
			} else {
				void this.runClipIterator({
					clip,
					startTime: currentTime,
					sessionId: this.playbackSessionId,
				});
			}
		}
	}

	private stopPlayback(): void {
		this.outputMeter.reset();
		if (this.scheduleTimer && typeof window !== "undefined") {
			window.clearInterval(this.scheduleTimer);
		}
		this.scheduleTimer = null;

		// Bump sessionId so any in-flight waitUntilCaughtUp resolves immediately
		// on its next onUpdate callback (sessionId mismatch → caller returns).
		this.playbackSessionId++;

		for (const iterator of this.clipIterators.values()) {
			void iterator.return();
		}
		this.clipIterators.clear();
		this.activeClipIds.clear();

		for (const source of this.queuedSources) {
			try {
				source.stop();
			} catch {}
			source.disconnect();
		}
		this.queuedSources.clear();
	}

	private async runClipIterator({
		clip,
		startTime,
		sessionId,
	}: {
		clip: AudioClipSource;
		startTime: number;
		sessionId: number;
	}): Promise<void> {
		const audioContext = this.ensureAudioContext();
		if (!audioContext) return;

		const sink = await this.getAudioSink({ clip });
		if (!sink || !this.editor.playback.getIsPlaying()) return;
		if (sessionId !== this.playbackSessionId) return;

		const clipStart = clip.startTime;
		const clipEnd = clip.startTime + clip.duration;
		const playbackTimeAfterSinkReady = this.getPlaybackTime();
		const iteratorStartTime = Math.max(
			startTime,
			clipStart,
			playbackTimeAfterSinkReady,
		);
		if (iteratorStartTime >= clipEnd) {
			return;
		}
		const sourceStartTime =
			clip.trimStart +
			getSourceTimeAtClipTime({
				clipTime: iteratorStartTime - clip.startTime,
				retime: clip.retime,
				sourceStart: clip.trimStart,
				timeScale: TICKS_PER_SECOND,
			});
		if (!Number.isFinite(sourceStartTime)) {
			return;
		}

		const iterator = sink.buffers(sourceStartTime);
		this.clipIterators.set(clip.id, iterator);
		let consecutiveDroppedBufferCount = 0;

		try {
			for await (const { buffer, timestamp } of iterator) {
				if (!this.editor.playback.getIsPlaying()) return;
				if (sessionId !== this.playbackSessionId) return;

				const timelineTime =
					clip.startTime +
					getClipTimeAtSourceTime({
						sourceTime: timestamp - clip.trimStart,
						retime: clip.retime,
						sourceStart: clip.trimStart,
						timeScale: TICKS_PER_SECOND,
					});
				if (timelineTime >= clipEnd) break;

				const node = audioContext.createBufferSource();
				node.buffer = buffer;
				if (clip.retime && clip.retime.mode !== "curve") {
					node.playbackRate.value = clampRetimeRate({ rate: clip.retime.rate });
				}
				const clipGain = audioContext.createGain();
				clipGain.gain.value = clip.volume;
				node.connect(clipGain);
				clipGain.connect(this.masterGain ?? audioContext.destination);

				const startTimestamp =
					this.playbackStartContextTime +
					this.playbackLatencyCompensationSeconds +
					(timelineTime - this.playbackStartTime);

				if (startTimestamp >= audioContext.currentTime) {
					node.start(startTimestamp);
					consecutiveDroppedBufferCount = 0;
				} else {
					const offset = audioContext.currentTime - startTimestamp;
					if (offset < buffer.duration) {
						node.start(audioContext.currentTime, offset);
						consecutiveDroppedBufferCount = 0;
					} else {
						consecutiveDroppedBufferCount += 1;
						if (consecutiveDroppedBufferCount >= 5) {
							const nextCompensationSeconds = Math.max(
								this.playbackLatencyCompensationSeconds,
								Math.min(0.25, offset + 0.01),
							);
							if (
								nextCompensationSeconds >
								this.playbackLatencyCompensationSeconds + 0.001
							) {
								this.playbackLatencyCompensationSeconds =
									nextCompensationSeconds;
							}
							const resyncStartTime = this.getPlaybackTime();
							this.clipIterators.delete(clip.id);
							void this.runClipIterator({
								clip,
								startTime: resyncStartTime,
								sessionId,
							});
							return;
						}
						continue;
					}
				}

				this.queuedSources.add(node);
				node.addEventListener("ended", () => {
					node.disconnect();
					clipGain.disconnect();
					this.queuedSources.delete(node);
				});

				const aheadTime = timelineTime - this.getPlaybackTime();
				if (aheadTime >= 1) {
					await this.waitUntilCaughtUp({
						timelineTime,
						targetAhead: 1,
						sessionId,
					});
				}
			}
		} catch (e: unknown) {
			if (
				e &&
				typeof e === "object" &&
				"name" in e &&
				(e as { name: string }).name === "InputDisposedError"
			) {
				// Input was disposed during playback stop — expected, ignore
			} else {
				throw e;
			}
		}

		this.clipIterators.delete(clip.id);
		// don't remove from activeClipIds - prevents scheduler from restarting this clip
		// the set is cleared on stopPlayback anyway
	}

	private async schedulePreparedClip({
		clip,
		startTime,
		sessionId,
	}: {
		clip: AudioClipSource;
		startTime: number;
		sessionId: number;
	}): Promise<void> {
		const audioContext = this.ensureAudioContext();
		if (!audioContext) return;

		const firstOffset = Math.max(0, startTime - clip.startTime);
		for (
			let clipStart = Math.floor(firstOffset / 10) * 10;
			clipStart < clip.duration;
			clipStart += 10
		) {
			if (
				sessionId !== this.playbackSessionId ||
				!this.editor.playback.getIsPlaying()
			)
				return;
			const clipDuration = Math.min(10, clip.duration - clipStart);
			let buffer: AudioBuffer | null;
			try {
				buffer = await this.getPreparedClipBuffer({
					clip,
					clipStart,
					clipDuration,
				});
			} catch (error) {
				console.error(
					`Audio preparation failed for clip ${clip.id}; this playback session is silent.`,
					error,
				);
				return;
			}
			if (
				!buffer ||
				sessionId !== this.playbackSessionId ||
				!this.editor.playback.getIsPlaying()
			)
				return;
			const effectiveStart = Math.max(
				startTime,
				clip.startTime + clipStart,
				this.getPlaybackTime(),
			);
			const chunkEnd = clip.startTime + clipStart + clipDuration;
			if (effectiveStart < chunkEnd) {
				const node = audioContext.createBufferSource();
				node.buffer = buffer;
				const gain = audioContext.createGain();
				node.connect(gain);
				gain.connect(this.masterGain ?? audioContext.destination);
				const timestamp =
					this.playbackStartContextTime +
					this.playbackLatencyCompensationSeconds +
					effectiveStart -
					this.playbackStartTime;
				const actualTimestamp = Math.max(timestamp, audioContext.currentTime);
				const actualClipOffset =
					effectiveStart - clip.startTime + actualTimestamp - timestamp;
				const bufferOffset = actualClipOffset - clipStart;
				if (bufferOffset < buffer.duration) {
					node.start(actualTimestamp, bufferOffset);
					this.scheduleClipGainAutomation({
						audioContext,
						clip: { ...clip, duration: clipStart + clipDuration },
						clipGain: gain,
						startTimestamp: actualTimestamp,
						startLocalTime: actualClipOffset,
					});
					this.queuedSources.add(node);
					node.addEventListener("ended", () => {
						node.disconnect();
						gain.disconnect();
						this.queuedSources.delete(node);
					});
				} else {
					node.disconnect();
					gain.disconnect();
				}
			}
			await this.waitUntilCaughtUp({
				timelineTime: chunkEnd,
				targetAhead: this.lookaheadSeconds,
				sessionId,
			});
		}
	}

	private waitUntilCaughtUp({
		timelineTime,
		targetAhead,
		sessionId,
	}: {
		timelineTime: number;
		targetAhead: number;
		sessionId: number;
	}): Promise<void> {
		if (
			sessionId !== this.playbackSessionId ||
			!this.editor.playback.getIsPlaying() ||
			timelineTime - this.getPlaybackTime() < targetAhead
		) {
			return Promise.resolve();
		}

		return new Promise<void>((resolve) => {
			const check = () => {
				if (
					sessionId !== this.playbackSessionId ||
					!this.editor.playback.getIsPlaying() ||
					timelineTime - this.getPlaybackTime() < targetAhead
				) {
					unsub();
					resolve();
				}
			};
			const unsub = this.editor.playback.onUpdate(check);
		});
	}

	private disposeSinks(): void {
		const iteratorReturns: Promise<unknown>[] = [];
		for (const iterator of this.clipIterators.values()) {
			const ret = iterator.return();
			if (ret && typeof ret.then === "function") {
				iteratorReturns.push(ret);
			}
		}
		this.clipIterators.clear();
		this.activeClipIds.clear();

		const disposeInputs = () => {
			for (const input of this.inputs.values()) {
				input.dispose();
			}
			this.inputs.clear();
			this.sinks.clear();
		};

		if (iteratorReturns.length > 0) {
			void Promise.allSettled(iteratorReturns).then(disposeInputs);
		} else {
			disposeInputs();
		}
	}

	private shouldUsePreparedClipBuffer({
		clip,
	}: {
		clip: AudioClipSource;
	}): boolean {
		return (
			this.hasCurveRetime({ clip }) ||
			hasAnimatedVolume({ element: clip.timelineElement }) ||
			shouldMaintainPitch({
				rate: clip.retime?.mode === "curve" ? 1 : (clip.retime?.rate ?? 1),
				maintainPitch: clip.retime?.maintainPitch,
			}) ||
			this.hasPluginAudioSource({ clip })
		);
	}

	private hasCurveRetime({ clip }: { clip: AudioClipSource }): boolean {
		return clip.retime?.mode === "curve";
	}

	/** True iff any registered plugin claims to own this clip's audio source. */
	private hasPluginAudioSource({ clip }: { clip: AudioClipSource }): boolean {
		return this.resolvePluginAudioSource({ clip }) !== undefined;
	}

	/**
	 * First-match-wins plugin dispatch across audio source handlers. The
	 * pipeline itself is agnostic to what the plugin does with the source
	 * (spatial audio, procedural TTS, ...).
	 */
	private resolvePluginAudioSource({
		clip,
	}: {
		clip: AudioClipSource;
	}): AudioSourceReplacement | undefined {
		const audioContext = this.ensureAudioContext();
		if (!audioContext) return undefined;

		const mediaAsset =
			this.editor.media.getAssets().find((a) => a.id === clip.sourceKey) ??
			null;

		this.kickAudioMetadataProbeIfNeeded({ mediaAsset, clip });
		const ctx: AudioSourceContext = {
			element: clip.timelineElement,
			mediaAsset: mediaAsset as unknown as Record<string, unknown> | null,
			source: clip.source,
			targetSampleRate: audioContext.sampleRate,
			clipTimeAtSource: (sourceTicks) =>
				getClipTimeAtSourceTime({
					sourceTime: sourceTicks - clip.timelineElement.trimStart,
					sourceStart: clip.timelineElement.trimStart,
					retime: clip.retime,
				}),
			retimeAudioBuffer: (sourceBuffer, range) =>
				renderRetimedBuffer({
					audioContext,
					sourceBuffer,
					trimStart: clip.trimStart,
					clipDuration: range?.clipDuration ?? clip.duration,
					retime: clip.retime,
					maintainPitch: clip.retime?.maintainPitch === true,
					clipStart: range?.clipStart ?? 0,
					sourceBufferStart: range?.sourceBufferStart ?? 0,
				}),
			resolveParam: (propertyPath, localTime, fallback) => {
				const movements =
					"movements" in clip.timelineElement
						? (clip.timelineElement.movements as MovementRange[])
						: undefined;
				return resolveMovementParam({
					movements,
					animations: clip.timelineElement.animations,
					propertyPath,
					localTime,
					fallbackValue: fallback,
				});
			},
		};

		for (const replacement of injectionDispatcher.dispatch(
			"audio.source",
			ctx,
		)) {
			if (replacement) return replacement;
		}
		return undefined;
	}

	private scheduleClipGainAutomation({
		audioContext,
		clip,
		clipGain,
		startTimestamp,
		startLocalTime,
	}: {
		audioContext: AudioContext;
		clip: AudioClipSource;
		clipGain: GainNode;
		startTimestamp: number;
		startLocalTime: number;
	}): void {
		clipGain.gain.cancelScheduledValues(startTimestamp);
		clipGain.gain.setValueAtTime(clip.volume, startTimestamp);

		if (!hasAnimatedVolume({ element: clip.timelineElement })) {
			return;
		}

		const points = buildAudioGainAutomation({
			element: clip.timelineElement,
			fromLocalTime: startLocalTime,
			toLocalTime: clip.duration,
		});

		if (points.length === 0) {
			return;
		}

		clipGain.gain.setValueAtTime(points[0].gain, startTimestamp);
		for (let index = 1; index < points.length; index++) {
			const point = points[index];
			const pointTimestamp =
				startTimestamp + (point.localTime - startLocalTime);
			if (pointTimestamp < audioContext.currentTime) {
				continue;
			}

			clipGain.gain.linearRampToValueAtTime(point.gain, pointTimestamp);
		}
	}

	private buildPreparedClipCacheKey({
		clip,
	}: {
		clip: AudioClipSource;
	}): string {
		return JSON.stringify({
			id: clip.id,
			sourceKey: clip.sourceKey,
			startTime: clip.startTime,
			duration: clip.duration,
			trimStart: clip.trimStart,
			trimEnd: clip.trimEnd,
			retime: clip.retime ?? null,
		});
	}

	private async getPreparedClipBuffer({
		clip,
		clipStart,
		clipDuration,
	}: {
		clip: AudioClipSource;
		clipStart: number;
		clipDuration: number;
	}): Promise<AudioBuffer | null> {
		const audioContext = this.ensureAudioContext();
		if (!audioContext) return null;
		const sourceStart =
			clip.trimStart +
			getSourceTimeAtClipTime({
				clipTime: clipStart,
				retime: clip.retime,
				sourceStart: clip.trimStart,
				timeScale: TICKS_PER_SECOND,
			});
		const sourceEnd =
			clip.trimStart +
			getSourceTimeAtClipTime({
				clipTime: clipStart + clipDuration,
				retime: clip.retime,
				sourceStart: clip.trimStart,
				timeScale: TICKS_PER_SECOND,
			});
		const range = {
			clipStart,
			clipDuration,
			sourceBufferStart: Math.max(0, sourceStart - 1),
			sourceBufferEnd: sourceEnd + 1,
		};
		const replacement = this.resolvePluginAudioSource({ clip });
		const cacheKey = `${replacement ? `plugin:${replacement.cacheKey}` : this.buildPreparedClipCacheKey({ clip })}:${clipStart}:${clipDuration}`;
		const existing = this.preparedClipBuffers.get(cacheKey);
		if (existing) return existing;
		const promise = (async () => {
			if (replacement) return replacement.renderPrepared(range);
			const sink = await this.getAudioSink({ clip });
			if (!sink)
				throw new Error(`Audio source is unavailable for clip ${clip.id}`);
			let decoded: AudioBuffer | null = null;
			for await (const { buffer, timestamp } of sink.buffers(
				range.sourceBufferStart,
				range.sourceBufferEnd,
			)) {
				decoded ??= audioContext.createBuffer(
					Math.min(2, buffer.numberOfChannels),
					Math.max(
						1,
						Math.ceil(
							(range.sourceBufferEnd - range.sourceBufferStart) *
								buffer.sampleRate,
						),
					),
					buffer.sampleRate,
				);
				if (decoded.sampleRate !== buffer.sampleRate)
					throw new Error("Audio sample rate changed inside a decoded range");
				const offset = Math.round(
					(timestamp - range.sourceBufferStart) * buffer.sampleRate,
				);
				const from = Math.max(0, -offset);
				const count = Math.min(
					buffer.length - from,
					decoded.length - Math.max(0, offset),
				);
				if (count <= 0) continue;
				for (let channel = 0; channel < decoded.numberOfChannels; channel++)
					decoded.copyToChannel(
						buffer.getChannelData(channel).subarray(from, from + count),
						channel,
						Math.max(0, offset),
					);
			}
			if (!decoded) return null;
			return renderRetimedBuffer({
				audioContext,
				sourceBuffer: decoded,
				trimStart: clip.trimStart,
				clipStart,
				clipDuration,
				sourceBufferStart: range.sourceBufferStart,
				retime: clip.retime,
				maintainPitch: clip.retime?.maintainPitch === true,
			});
		})();
		this.preparedClipBuffers.set(cacheKey, promise);
		if (this.preparedClipBuffers.size > 8) {
			const oldest = this.preparedClipBuffers.keys().next().value;
			if (oldest !== undefined) this.preparedClipBuffers.delete(oldest);
		}
		try {
			const buffer = await promise;
			if (!buffer && this.preparedClipBuffers.get(cacheKey) === promise)
				this.preparedClipBuffers.delete(cacheKey);
			return buffer;
		} catch (error) {
			if (this.preparedClipBuffers.get(cacheKey) === promise)
				this.preparedClipBuffers.delete(cacheKey);
			throw error;
		}
	}

	private async getAudioSink({
		clip,
	}: {
		clip: AudioClipSource;
	}): Promise<AudioBufferSink | null> {
		const existingSink = this.sinks.get(clip.sourceKey);
		if (existingSink) return existingSink;

		try {
			const input = new Input({
				source: mediaInputSourceAdapter.create(clip.source),
				formats: ALL_FORMATS,
			});
			const audioTrack = await input.getPrimaryAudioTrack();
			if (!audioTrack) {
				input.dispose();
				return null;
			}

			const sink = new AudioBufferSink(audioTrack);
			this.inputs.set(clip.sourceKey, input);
			this.sinks.set(clip.sourceKey, sink);
			return sink;
		} catch (error) {
			console.warn("Failed to initialize audio sink:", error);
			return null;
		}
	}
}

/**
 * De-dupe by `(clipId, reason)` — `computeAudioShapeSignature` fires on
 * every timeline notify, so a naive log would blast the console. Once
 * per (clip, reason) is enough to pinpoint why the plugin path isn't
 * being reached.
 */
const PLUGIN_PROBE_SKIP_SEEN = new Map<string, string>();

function logProbeSkip({
	clipId,
	reason,
}: {
	clipId: string;
	reason: string;
}): void {
	if (PLUGIN_PROBE_SKIP_SEEN.get(clipId) === reason) return;
	PLUGIN_PROBE_SKIP_SEEN.set(clipId, reason);
	console.debug(
		`[audio-manager] plugin probe skipped for clip=${clipId}: ${reason}`,
	);
}
