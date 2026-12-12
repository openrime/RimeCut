import type {
	RetimeConfig,
	SceneTracks,
	TemplateClipElement,
} from "@/lib/timeline";
import type { AudioCapableElement } from "@/lib/timeline/audio-state";
import type { MediaAsset } from "@/lib/media/types";
import { Input, ALL_FORMATS, AudioBufferSink } from "mediabunny";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";
import { clampRetimeRate, shouldMaintainPitch } from "@/lib/retime/rate";
import {
	getClipTimeAtSourceTime,
	getSourceTimeAtClipTime,
	getSourceTimesAtClipTimes,
} from "@/lib/retime/resolve";
import { renderRetimedBuffer } from "@/lib/retime/audio-stretch";
import {
	hasAnimatedVolume,
	resolveEffectiveAudioGain,
} from "@/lib/timeline/audio-state";
import { doesElementHaveEnabledAudio } from "@/lib/timeline/audio-separation";
import { canElementHaveAudio, hasMediaId } from "@/lib/timeline/element-utils";
import { canTrackHaveAudio } from "@/lib/timeline";
import { mediaSupportsAudio } from "@/lib/media/media-utils";
import { applyAudioMasteringToBuffer } from "@/lib/media/audio-mastering";
import { TICKS_PER_SECOND } from "@/lib/wasm";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { resolveMovementParam } from "@/lib/movement/evaluator";
import type { AudioSourceContext, AudioSourceReplacement } from "@rimecut/api";

const MAX_AUDIO_CHANNELS = 2;

/** Length of one mixing window. Bounds peak memory for any timeline length. */
const WINDOW_SECONDS = 10;
/** Extra source audio decoded around a window to cover resampler padding. */
const WINDOW_PAD_SECONDS = 1;
/**
 * Pitch-preserved retime is rendered in clip-time segments of this length so
 * the rendered cache stays bounded on multi-hour clips.
 */

/** Converts an already-clamped timeline window to its exact output frame count. */
export function getWindowFrameCount({
	windowStart,
	windowEnd,
	sampleRate,
}: {
	windowStart: number;
	windowEnd: number;
	sampleRate: number;
}): number {
	return Math.max(1, Math.ceil((windowEnd - windowStart) * sampleRate));
}
const PITCH_SEGMENT_SECONDS = 30;

export interface WindowedAudioElement {
	readonly timelineElement: AudioCapableElement;
	readonly mediaAsset: MediaAsset;
	readonly source: MediaAsset["source"];
	/** Timeline position of the clip start, in seconds. */
	readonly startTime: number;
	/** Clip duration on the timeline, in seconds. */
	readonly duration: number;
	/** Source-space trim offset, in seconds. */
	readonly trimStart: number;
	readonly trimEnd: number;
	readonly volume: number;
	readonly muted: boolean;
	readonly retime?: RetimeConfig;
}

interface DecodedRange {
	/** PCM resampled to the mixer sample rate, starting at `sourceStartSeconds`. */
	buffer: AudioBuffer;
	sourceStartSeconds: number;
}

/**
 * Collects the audible audio elements of a timeline without decoding any
 * audio. Nested template clips are flattened with their parent start offset
 * applied. Library (non-upload) audio elements are not supported here; the
 * callers that need them still use the whole-clip collector.
 */
export async function collectWindowedAudioElements({
	tracks,
	mediaAssets,
}: {
	tracks: SceneTracks;
	mediaAssets: MediaAsset[];
}): Promise<WindowedAudioElement[]> {
	const orderedTracks = [...tracks.overlay, tracks.main, ...tracks.audio];
	const mediaMap = new Map<string, MediaAsset>(
		mediaAssets.map((asset) => [asset.id, asset]),
	);
	const elements: WindowedAudioElement[] = [];

	for (const track of orderedTracks) {
		const isTrackMuted = canTrackHaveAudio(track) && track.muted;
		for (const element of track.elements) {
			if (element.type === "template-clip") {
				if (element.duration <= 0) continue;
				const templateElement = element as TemplateClipElement;
				const nested = await collectWindowedAudioElements({
					tracks: templateElement.templateScene.tracks,
					mediaAssets,
				});
				const parentStart = element.startTime / TICKS_PER_SECOND;
				for (const nestedElement of nested) {
					elements.push({
						...nestedElement,
						startTime: nestedElement.startTime + parentStart,
					});
				}
				continue;
			}

			if (!canElementHaveAudio(element)) continue;
			const mediaAsset = hasMediaId(element)
				? (mediaMap.get(element.mediaId) ?? null)
				: null;
			if (!doesElementHaveEnabledAudio({ element, mediaAsset })) continue;
			if (!mediaAsset) continue;
			if (
				element.type === "video" &&
				!mediaSupportsAudio({ media: mediaAsset })
			)
				continue;

			elements.push({
				timelineElement: element,
				mediaAsset,
				source: mediaAsset.source,
				startTime: element.startTime / TICKS_PER_SECOND,
				duration: element.duration / TICKS_PER_SECOND,
				trimStart: element.trimStart / TICKS_PER_SECOND,
				trimEnd: element.trimEnd / TICKS_PER_SECOND,
				volume: resolveEffectiveAudioGain({
					element,
					trackMuted: isTrackMuted,
					localTime: 0,
				}),
				muted:
					isTrackMuted ||
					((element.params.muted as boolean | undefined) ?? false),
				retime: element.retime,
			});
		}
	}

	return elements;
}
interface PitchSegment {
	/** Index of the rendered clip-time segment. */
	segmentIndex: number;
	buffer: AudioBuffer;
}

/**
 * Streams mixed timeline audio in bounded windows. Neither the mixed output
 * nor any element's decoded audio is ever held at full-timeline length.
 */
export class WindowedAudioMixer {
	readonly sampleRate: number;
	private readonly audioContext: Pick<
		AudioContext,
		"sampleRate" | "createBuffer"
	>;
	private readonly elements: WindowedAudioElement[];
	private readonly timelineDuration: number;
	/** Latest decoded source range per element; windows advance monotonically. */
	private readonly rangeCache = new Map<WindowedAudioElement, DecodedRange>();
	/** Latest rendered pitch segment per element. */
	private readonly pitchSegments = new Map<
		WindowedAudioElement,
		PitchSegment
	>();

	private constructor(
		audioContext: Pick<AudioContext, "sampleRate" | "createBuffer">,
		elements: WindowedAudioElement[],
		sampleRate: number,
	) {
		this.audioContext = audioContext;
		this.elements = elements;
		this.sampleRate = sampleRate;
		this.timelineDuration = elements.reduce(
			(max, element) => Math.max(max, element.startTime + element.duration),
			0,
		);
	}

	static async create({
		tracks,
		mediaAssets,
		sampleRate,
		audioContext,
	}: {
		tracks: SceneTracks;
		mediaAssets: MediaAsset[];
		sampleRate: number;
		audioContext: Pick<AudioContext, "sampleRate" | "createBuffer">;
	}): Promise<WindowedAudioMixer | null> {
		const elements = await collectWindowedAudioElements({
			tracks,
			mediaAssets,
		});
		if (!elements.some((element) => !element.muted)) return null;
		return new WindowedAudioMixer(audioContext, elements, sampleRate);
	}

	/**
	 * Yields successive timeline windows of mixed audio, each an AudioBuffer of
	 * up to `windowSeconds` at the mixer sample rate, stereo, silence included.
	 * Windows are yielded in ascending timeline order.
	 */
	async *windows(
		windowSeconds = WINDOW_SECONDS,
	): AsyncGenerator<AudioBuffer, void, unknown> {
		const totalWindows = Math.max(
			1,
			Math.ceil(this.timelineDuration / windowSeconds),
		);

		for (let windowIndex = 0; windowIndex < totalWindows; windowIndex++) {
			const windowStart = windowIndex * windowSeconds;
			const windowEnd = Math.min(
				this.timelineDuration,
				windowStart + windowSeconds,
			);
			const frameCount = getWindowFrameCount({
				windowStart,
				windowEnd,
				sampleRate: this.sampleRate,
			});
			yield await this.renderWindow(windowStart, windowEnd, frameCount);
		}
	}

	/** Render one exact Rust-scheduled sample interval, including silence. */
	async renderSamples(
		startSample: number,
		sampleCount: number,
	): Promise<AudioBuffer> {
		if (
			!Number.isSafeInteger(startSample) ||
			startSample < 0 ||
			!Number.isSafeInteger(sampleCount) ||
			sampleCount < 0
		) {
			throw new RangeError(
				"audio sample interval must use nonnegative integers",
			);
		}
		const windowStart = startSample / this.sampleRate;
		const windowEnd = (startSample + sampleCount) / this.sampleRate;
		return this.renderWindow(windowStart, windowEnd, sampleCount);
	}

	private async renderWindow(
		windowStart: number,
		windowEnd: number,
		frameCount: number,
	): Promise<AudioBuffer> {
		const output = this.audioContext.createBuffer(
			MAX_AUDIO_CHANNELS,
			frameCount,
			this.sampleRate,
		);
		for (const element of this.elements) {
			if (element.muted) continue;
			const clipEnd = element.startTime + element.duration;
			if (clipEnd <= windowStart || element.startTime >= windowEnd) continue;
			await this.mixElementIntoWindow(element, output, {
				windowStart,
				windowEnd,
			});
		}
		return applyAudioMasteringToBuffer({ audioBuffer: output });
	}

	private async mixElementIntoWindow(
		element: WindowedAudioElement,
		output: AudioBuffer,
		{ windowStart, windowEnd }: { windowStart: number; windowEnd: number },
	): Promise<void> {
		const relStart = Math.max(0, windowStart - element.startTime);
		const relEnd = Math.min(element.duration, windowEnd - element.startTime);
		const replacement = this.resolvePluginAudioSource(element);
		if (replacement) {
			const sourceStart =
				element.trimStart +
				getSourceTimeAtClipTime({
					clipTime: relStart,
					retime: element.retime,
					sourceStart: element.trimStart,
					timeScale: TICKS_PER_SECOND,
				});
			const sourceEnd =
				element.trimStart +
				getSourceTimeAtClipTime({
					clipTime: relEnd,
					retime: element.retime,
					sourceStart: element.trimStart,
					timeScale: TICKS_PER_SECOND,
				});
			let rendered: AudioBuffer;
			try {
				rendered = await replacement.renderPrepared({
					clipStart: relStart,
					clipDuration: relEnd - relStart,
					sourceBufferStart: Math.max(0, sourceStart - WINDOW_PAD_SECONDS),
					sourceBufferEnd: sourceEnd + WINDOW_PAD_SECONDS,
				});
			} catch (error) {
				console.error(
					`Audio provider failed for clip ${element.timelineElement.id} at [${relStart}, ${relEnd}) seconds; this interval is silent.`,
					error,
				);
				return;
			}
			const outputL = output.getChannelData(0);
			const outputR = output.getChannelData(1);
			const renderedL = rendered.getChannelData(0);
			const renderedR =
				rendered.numberOfChannels > 1 ? rendered.getChannelData(1) : renderedL;
			const outStart = Math.floor(
				(element.startTime + relStart - windowStart) * this.sampleRate,
			);
			for (
				let i = 0;
				i < renderedL.length && outStart + i < outputL.length;
				i++
			) {
				if (outStart + i < 0) continue;
				const gain = hasAnimatedVolume({ element: element.timelineElement })
					? resolveEffectiveAudioGain({
							element: element.timelineElement,
							localTime: relStart + i / this.sampleRate,
						})
					: element.volume;
				outputL[outStart + i] += renderedL[i] * gain;
				outputR[outStart + i] += renderedR[i] * gain;
			}
			return;
		}

		const rate = clampRetimeRate({
			rate: element.retime?.mode === "curve" ? 1 : (element.retime?.rate ?? 1),
		});
		const pitchPreserved =
			element.retime?.maintainPitch === true &&
			(element.retime.mode === "curve" ||
				(shouldMaintainPitch({ rate, maintainPitch: true }) &&
					Math.abs(rate - 1) > 1e-6));

		if (pitchPreserved) {
			await this.mixPitchPreserved(element, output, {
				windowStart,
				windowEnd,
			});
			return;
		}

		const sourceStart =
			element.trimStart +
			getSourceTimeAtClipTime({
				clipTime: relStart,
				retime: element.retime,
				sourceStart: element.trimStart,
				timeScale: TICKS_PER_SECOND,
			});
		const sourceEnd =
			element.trimStart +
			getSourceTimeAtClipTime({
				clipTime: relEnd,
				retime: element.retime,
				sourceStart: element.trimStart,
				timeScale: TICKS_PER_SECOND,
			});

		const pcm = await this.decodeElementRange(element, sourceStart, sourceEnd);
		if (!pcm) return;

		const outputL = output.getChannelData(0);
		const outputR = output.getChannelData(1);
		const srcL = pcm.buffer.getChannelData(0);
		const srcR =
			pcm.buffer.numberOfChannels > 1 ? pcm.buffer.getChannelData(1) : srcL;

		const outStartIndex = Math.floor(
			(element.startTime + relStart - windowStart) * this.sampleRate,
		);
		const outSampleCount = Math.ceil((relEnd - relStart) * this.sampleRate);
		const clipTimes = Float64Array.from(
			{ length: outSampleCount },
			(_, i) => relStart + i / this.sampleRate,
		);
		const sourceOffsets = getSourceTimesAtClipTimes({
			clipTimes,
			retime: element.retime,
			sourceStart: element.trimStart,
			timeScale: TICKS_PER_SECOND,
		});

		for (let i = 0; i < outSampleCount; i++) {
			const outIndex = outStartIndex + i;
			if (outIndex < 0 || outIndex >= outputL.length) continue;
			const clipTime = relStart + i / this.sampleRate;
			const sourceTime = element.trimStart + sourceOffsets[i];
			const srcIndex = (sourceTime - pcm.sourceStartSeconds) * this.sampleRate;
			if (srcIndex < 0 || srcIndex >= srcL.length) continue;
			const lower = Math.floor(srcIndex);
			const upper = Math.min(srcL.length - 1, lower + 1);
			const fraction = srcIndex - lower;
			const gain = hasAnimatedVolume({ element: element.timelineElement })
				? resolveEffectiveAudioGain({
						element: element.timelineElement,
						localTime: clipTime,
					})
				: element.volume;
			outputL[outIndex] +=
				(srcL[lower] * (1 - fraction) + srcL[upper] * fraction) * gain;
			outputR[outIndex] +=
				(srcR[lower] * (1 - fraction) + srcR[upper] * fraction) * gain;
		}
	}

	private async mixPitchPreserved(
		element: WindowedAudioElement,
		output: AudioBuffer,
		{
			windowStart,
			windowEnd,
			outputWindowStart = windowStart,
		}: { windowStart: number; windowEnd: number; outputWindowStart?: number },
	): Promise<void> {
		const relStart = Math.max(0, windowStart - element.startTime);
		const relEnd = Math.min(element.duration, windowEnd - element.startTime);
		const segmentIndex = Math.floor(relStart / PITCH_SEGMENT_SECONDS);
		const segmentClipStart = segmentIndex * PITCH_SEGMENT_SECONDS;
		const segmentClipEnd = Math.min(
			element.duration,
			segmentClipStart + PITCH_SEGMENT_SECONDS,
		);
		if (relEnd > segmentClipEnd) {
			await this.mixPitchPreserved(element, output, {
				windowStart,
				windowEnd: element.startTime + segmentClipEnd,
				outputWindowStart,
			});
			await this.mixPitchPreserved(element, output, {
				windowStart: element.startTime + segmentClipEnd,
				windowEnd,
				outputWindowStart,
			});
			return;
		}
		if (segmentClipEnd <= segmentClipStart) return;

		let segment = this.pitchSegments.get(element);
		if (!segment || segment.segmentIndex !== segmentIndex) {
			const pcm = await this.decodeElementRange(
				element,
				element.trimStart +
					getSourceTimeAtClipTime({
						clipTime: segmentClipStart,
						retime: element.retime,
						sourceStart: element.trimStart,
						timeScale: TICKS_PER_SECOND,
					}),
				element.trimStart +
					getSourceTimeAtClipTime({
						clipTime: segmentClipEnd,
						retime: element.retime,
						sourceStart: element.trimStart,
						timeScale: TICKS_PER_SECOND,
					}),
			);
			if (!pcm) return;
			const rendered = await renderRetimedBuffer({
				audioContext: this.audioContext,
				sourceBuffer: pcm.buffer,
				trimStart: element.trimStart,
				clipDuration: segmentClipEnd - segmentClipStart,
				retime: element.retime,
				maintainPitch: true,
				clipStart: segmentClipStart,
				sourceBufferStart: pcm.sourceStartSeconds,
			});
			segment = { segmentIndex, buffer: rendered };
			this.pitchSegments.set(element, segment);
		}
		const rendered = segment.buffer;

		const outputL = output.getChannelData(0);
		const outputR = output.getChannelData(1);
		const renderedL = rendered.getChannelData(0);
		const renderedR =
			rendered.numberOfChannels > 1 ? rendered.getChannelData(1) : renderedL;

		const outStartIndex = Math.floor(
			(element.startTime + relStart - outputWindowStart) * this.sampleRate,
		);
		const srcStartIndex = Math.floor(
			(relStart - segmentClipStart) * this.sampleRate,
		);
		const count = Math.min(
			Math.ceil((relEnd - relStart) * this.sampleRate),
			renderedL.length - srcStartIndex,
			outputL.length - outStartIndex,
		);

		for (let i = 0; i < count; i++) {
			const outIndex = outStartIndex + i;
			if (outIndex < 0 || outIndex >= outputL.length) continue;
			const clipTime = relStart + i / this.sampleRate;
			const gain = hasAnimatedVolume({ element: element.timelineElement })
				? resolveEffectiveAudioGain({
						element: element.timelineElement,
						localTime: clipTime,
					})
				: element.volume;
			outputL[outIndex] += renderedL[srcStartIndex + i] * gain;
			outputR[outIndex] += renderedR[srcStartIndex + i] * gain;
		}
	}

	/**
	 * Decodes `[start, end)` seconds of the element's source audio track and
	 * resamples it to the mixer sample rate. The latest range per element is
	 * cached; overlapping requests are served from it.
	 */
	private async decodeElementRange(
		element: WindowedAudioElement,
		start: number,
		end: number,
	): Promise<DecodedRange | null> {
		const cached = this.rangeCache.get(element);
		if (cached) {
			const cachedEnd =
				cached.sourceStartSeconds + cached.buffer.length / this.sampleRate;
			if (
				cached.sourceStartSeconds <= start &&
				end <= cachedEnd &&
				end > cached.sourceStartSeconds
			) {
				return cached;
			}
		}

		const input = new Input({
			source: mediaInputSourceAdapter.create(element.source),
			formats: ALL_FORMATS,
		});
		try {
			const audioTrack = await input.getPrimaryAudioTrack();
			if (!audioTrack) return null;

			const sink = new AudioBufferSink(audioTrack);
			const pad = WINDOW_PAD_SECONDS;
			const decodeStart = Math.max(0, start - pad);
			const decodeEnd = end + pad;
			let nativeBuffer: AudioBuffer | null = null;
			for await (const { buffer, timestamp } of sink.buffers(
				decodeStart,
				decodeEnd,
			)) {
				nativeBuffer ??= this.audioContext.createBuffer(
					Math.min(MAX_AUDIO_CHANNELS, buffer.numberOfChannels),
					Math.max(1, Math.ceil((decodeEnd - decodeStart) * buffer.sampleRate)),
					buffer.sampleRate,
				);
				if (nativeBuffer.sampleRate !== buffer.sampleRate)
					throw new Error("Audio sample rate changed inside a decoded range");
				const offset = Math.round(
					(timestamp - decodeStart) * buffer.sampleRate,
				);
				const from = Math.max(0, -offset);
				const count = Math.min(
					buffer.length - from,
					nativeBuffer.length - Math.max(0, offset),
				);
				if (count <= 0) continue;
				for (
					let channel = 0;
					channel < nativeBuffer.numberOfChannels;
					channel++
				)
					nativeBuffer.copyToChannel(
						buffer.getChannelData(channel).subarray(from, from + count),
						channel,
						Math.max(0, offset),
					);
			}
			if (!nativeBuffer) return null;
			const offline = new OfflineAudioContext(
				nativeBuffer.numberOfChannels,
				Math.max(1, Math.ceil((decodeEnd - decodeStart) * this.sampleRate)),
				this.sampleRate,
			);
			const sourceNode = offline.createBufferSource();
			sourceNode.buffer = nativeBuffer;
			sourceNode.connect(offline.destination);
			sourceNode.start(0);
			const resampled = await offline.startRendering();

			const range: DecodedRange = {
				buffer: resampled,
				sourceStartSeconds: decodeStart,
			};
			this.rangeCache.set(element, range);
			return range;
		} catch (error) {
			console.warn("Failed to decode clip audio:", error);
			return null;
		} finally {
			input.dispose();
		}
	}
	private resolvePluginAudioSource(
		element: WindowedAudioElement,
	): AudioSourceReplacement | undefined {
		const context: AudioSourceContext = {
			element: element.timelineElement,
			mediaAsset: element.mediaAsset as unknown as Record<string, unknown>,
			source: element.source,
			targetSampleRate: this.sampleRate,
			clipTimeAtSource: (sourceTicks) =>
				getClipTimeAtSourceTime({
					sourceTime: sourceTicks - element.timelineElement.trimStart,
					sourceStart: element.timelineElement.trimStart,
					retime: element.retime,
				}),
			retimeAudioBuffer: (sourceBuffer, range) =>
				renderRetimedBuffer({
					audioContext: this.audioContext,
					sourceBuffer,
					trimStart: element.trimStart,
					clipDuration: range?.clipDuration ?? element.duration,
					retime: element.retime,
					maintainPitch: element.retime?.maintainPitch === true,
					clipStart: range?.clipStart ?? 0,
					sourceBufferStart: range?.sourceBufferStart ?? element.trimStart,
				}),
			resolveParam: (propertyPath, localTime, fallback) =>
				resolveMovementParam({
					movements:
						"movements" in element.timelineElement
							? element.timelineElement.movements
							: undefined,
					animations: element.timelineElement.animations,
					propertyPath,
					localTime,
					fallbackValue: fallback,
				}),
		};
		for (const replacement of injectionDispatcher.dispatch(
			"audio.source",
			context,
		))
			if (replacement) return replacement;
		return undefined;
	}

	/** Frees per-element caches. Call after the last window. */
	dispose(): void {
		this.rangeCache.clear();
		this.pitchSegments.clear();
	}
}
