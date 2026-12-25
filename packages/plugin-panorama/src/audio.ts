/**
 * plugin-panorama audio backend — the "球→平面" closed loop for AmbiX audio.
 * Bridges the open-source `AudioSourceHandler` contract to the premium
 * `PanoramaAudioDecoder` wasm class. Host `AudioManager` sees only a plain
 * stereo `AudioBuffer`; ambisonic domain concepts stay inside this file.
 *
 * Data flow (§6.4 of the design doc):
 *   INSV / AmbiX file
 *     → mediabunny Input (AudioSampleSink preferred, AudioBufferSink fallback)
 *     → planar 4ch f32 (W Y Z X, ACN + SN3D)
 *     → resample to host targetSampleRate
 *     → pose keyframes from panorama.pan/tilt/roll animation channels
 *     → PanoramaAudioDecoder.render_from_audiodata_planes (wasm)
 *     → stereo AudioBuffer.
 */

import type {
	AudioSourceContext,
	AudioSourceHandler,
	AudioSourceReplacement,
	MediaSource,
} from "@rimecut/api";
import { ALL_FORMATS, AudioSampleSink, Input } from "mediabunny";
import type { PanoramaWasmModule } from "./wasm-runtime";
import { loadPanoramaWasm } from "./wasm-runtime";
import { readPanoramaFromParams } from "./scene";
import { mediaInputSourceAdapter } from "./media-input-source";
import { hashKeyframes } from "./animation-hash";

type PanoramaAudioDecoder = InstanceType<
	PanoramaWasmModule["PanoramaAudioDecoder"]
>;

const DEG_TO_RAD = Math.PI / 180;

// Match the sibling provider's wasm binding enum encoding.
const CONVENTION_AMBIX = 0;
const LAYOUT_STEREO = 0;
const LAYOUT_BINAURAL = 1;

const KEYFRAME_STRIDE_MS = 5;

const POSE_PROPERTY_PATHS = [
	"panorama.pan",
	"panorama.tilt",
	"panorama.roll",
] as const;

/**
 * Ambisonic B-format is supported by public dual-lens formats (Insta360
 * `.insv`, DJI `.osv`) or any source declaring explicit generic ambisonic
 * metadata, combined with the 4-channel audio convention.
 *
 * GoPro `.360` is excluded — its audio track ships as standard stereo,
 * not 4-channel AmbiX. Aspect-ratio-detected equirectangular (2:1) footage
 * is also excluded unless explicit ambisonic metadata is present.
 */
const AMBISONIC_PUBLIC_DEVICES: Record<string, true> = {
	insta360: true,
	dji: true,
};

// ─── Types ────────────────────────────────────────────────────────────────

type OutputLayout = "stereo" | "binaural";

interface PoseRad {
	yawRad: number;
	pitchRad: number;
	rollRad: number;
}

/**
 * v1 head-tracking-interface reservation: any pose source can be swapped for
 * `AnimationChannelPoseSource` without touching the render pipeline or wasm
 * layer. WebXR / Vision Pro IMU sources plug in here.
 */
interface PoseSource {
	/** clip-local seconds → observer pose (ambisonic-field convention already applied). */
	poseAtSecond(seconds: number): PoseRad;
	/** Cache-key contribution; must change whenever `poseAtSecond` output would. */
	stateHash(): string;
}

// ─── Public facet ────────────────────────────────────────────────────────

export function buildAudioSourceHandler(): AudioSourceHandler {
	return {
		resolveSource(ctx: AudioSourceContext): AudioSourceReplacement | undefined {
			return resolveSource(ctx);
		},
		dispose() {
			disposeDecoderCache();
		},
	};
}

function resolveSource(
	ctx: AudioSourceContext,
): AudioSourceReplacement | undefined {
	const asset = ctx.mediaAsset;
	const params = ctx.element.params;

	// The two authoritative facts, read inline so a reader sees the whole
	// gate at once:
	//   1) Public format defaults or explicit generic ambisonic metadata.
	//   2) audio.channels === 4 — probed at media import / project load by
	//      the host MediaManager (playback-path reconcile re-checks as a
	//      fallback), so the gate resolves without pressing play.
	const panoramic =
		asset && typeof asset.panoramic === "object"
			? (asset.panoramic as Record<string, unknown>)
			: null;
	const sourceDevice =
		panoramic && typeof panoramic.sourceDevice === "string"
			? panoramic.sourceDevice
			: undefined;
	const audio =
		asset && typeof asset.audio === "object"
			? (asset.audio as Record<string, unknown>)
			: null;
	const audioChannels =
		audio && typeof audio.channels === "number" ? audio.channels : undefined;

	const isAmbisonicSource =
		(panoramic as { ambisonic?: boolean } | null)?.ambisonic === true ||
		(sourceDevice !== undefined &&
			AMBISONIC_PUBLIC_DEVICES[sourceDevice] === true);
	const ambisonicCapable = isAmbisonicSource && audioChannels === 4;
	const enabled = params["panorama.spatialAudio.enabled"] === true;

	logResolveDecision({
		elementId: ctx.element.id,
		ambisonicCapable,
		enabled,
		sourceDevice,
		audioChannels,
		params,
	});

	if (!ambisonicCapable || !enabled) return undefined;

	const staticDesc = readPanoramaFromParams({
		params,
		isPanoramic: true,
		allowOutOfDomainSphere: true,
	});
	if (!staticDesc) return undefined;

	const outputLayout = readOutputLayout(params);
	const poseSource = createAnimationChannelPoseSource({
		animations: ctx.element.animations,
		movements: ctx.element.movements,
		resolveParam: (propertyPath, sourceTicks, fallback) =>
			ctx.resolveParam(
				propertyPath,
				ctx.clipTimeAtSource(sourceTicks),
				fallback,
			),
		staticDesc: {
			pan: staticDesc.pan,
			tilt: staticDesc.tilt,
			roll: staticDesc.roll,
		},
	});

	const cacheKey = [
		"panorama-spatial",
		ctx.element.id,
		poseSource.stateHash(),
		outputLayout,
		ctx.element.trimStart,
		ctx.element.duration,
		JSON.stringify(ctx.element.retime ?? null),
		ctx.targetSampleRate,
	].join(":");

	return {
		cacheKey,
		renderPrepared: (range) => {
			if (!range) {
				throw new Error(
					"panorama-audio requires an explicit bounded render range",
				);
			}
			const prepared = decoderQueue.then(async () => {
				const sourceBuffer = await renderStereo({
					source: ctx.source,
					poseSource,
					outputLayout,
					targetSampleRate: ctx.targetSampleRate,
					sourceStart: range.sourceBufferStart,
					sourceEnd: range.sourceBufferEnd,
				});
				return ctx.retimeAudioBuffer(sourceBuffer, range);
			});
			decoderQueue = prepared.then(
				() => undefined,
				() => undefined,
			);
			return prepared;
		},
	};
}

interface ResolveDecisionLog {
	elementId: string;
	ambisonicCapable: boolean;
	enabled: boolean;
	sourceDevice: string | undefined;
	audioChannels: number | undefined;
	params: Record<string, unknown>;
}

/**
 * De-dupe by `elementId + decision signature` so we log each transition
 * once. AudioManager probes `resolveSource` for every clip on every
 * signature change — logging every call would drown the console.
 */
const RESOLVE_LOG_SEEN = new Map<string, string>();

function logResolveDecision(args: ResolveDecisionLog): void {
	const {
		elementId,
		ambisonicCapable,
		enabled,
		sourceDevice,
		audioChannels,
		params,
	} = args;
	const sig = `${ambisonicCapable}|${enabled}`;
	if (RESOLVE_LOG_SEEN.get(elementId) === sig) return;
	RESOLVE_LOG_SEEN.set(elementId, sig);
	const decision = ambisonicCapable && enabled ? "MATCH" : "SKIP";
	// eslint-disable-next-line no-console
	console.log(
		`[panorama-audio] resolveSource ${decision} for element=${elementId}`,
		{
			ambisonicCapable,
			spatialAudioEnabled: enabled,
			sourceDevice,
			audioChannels,
			spatialParams: {
				enabled: params["panorama.spatialAudio.enabled"],
				output: params["panorama.spatialAudio.output"],
			},
		},
	);
}

function readOutputLayout(params: Record<string, unknown>): OutputLayout {
	return params["panorama.spatialAudio.output"] === "binaural"
		? "binaural"
		: "stereo";
}

function layoutToU32(layout: OutputLayout): number {
	return layout === "binaural" ? LAYOUT_BINAURAL : LAYOUT_STEREO;
}

// Audio and video share clip-local parameter evaluation, including movement curves.

interface AnimationChannelPoseSourceArgs {
	animations: Record<string, unknown> | undefined;
	movements: readonly unknown[] | undefined;
	resolveParam: AudioSourceContext["resolveParam"];
	staticDesc: { pan: number; tilt: number; roll: number };
}

function createAnimationChannelPoseSource(
	args: AnimationChannelPoseSourceArgs,
): PoseSource {
	const { animations, movements, staticDesc, resolveParam } = args;
	return {
		poseAtSecond(seconds: number): PoseRad {
			const ticks = seconds * HOST_TICKS_PER_SECOND;
			const panDeg = resolveParam("panorama.pan", ticks, staticDesc.pan);
			const tiltDeg = resolveParam("panorama.tilt", ticks, staticDesc.tilt);
			const rollDeg = resolveParam("panorama.roll", ticks, staticDesc.roll);
			// Pass camera orientation unchanged; Rust applies its inverse in ACN space.
			return {
				yawRad: panDeg * DEG_TO_RAD,
				pitchRad: tiltDeg * DEG_TO_RAD,
				rollRad: rollDeg * DEG_TO_RAD,
			};
		},
		stateHash() {
			// Both static params AND keyframes drive the pose. Slider drags
			// change the static param without touching animations, so hashing
			// animations alone would miss the delta and yield a stale cached
			// buffer. Include the static base with tick precision.
			const staticSig = [
				staticDesc.pan.toFixed(4),
				staticDesc.tilt.toFixed(4),
				staticDesc.roll.toFixed(4),
			].join(",");
			return `${staticSig}|${hashKeyframes(animations, POSE_PROPERTY_PATHS)}|${JSON.stringify(movements ?? [])}`;
		},
	};
}

const HOST_TICKS_PER_SECOND = 120_000;

// ─── Render pipeline (streaming, bounded per-chunk memory) ─────────────
//
// Design goal: keep peak memory to O(chunk) so a 1-hour AmbiX clip does
// not OOM the tab. See docs/rimecut-feature-dev-ambisonics-design.md
// §9.3 and the streaming design notes accompanying this file.
//
// Pipeline per clip:
//   AudioSampleSink stream
//     → (per sample) copyTo 4 wasm-owned Float32Array chunk slots
//     → PanoramaResampler4.process (only when native rate ≠ target)
//     → PanoramaAudioDecoder.push_planar_chunk
//     → AudioBuffer.copyToChannel at running writeCursor
//   drain_tail on the resampler
//
interface RenderStereoArgs {
	source: MediaSource;
	poseSource: PoseSource;
	outputLayout: OutputLayout;
	targetSampleRate: number;
	sourceStart: number;
	sourceEnd: number;
}

/**
 * Chunk size used to bound per-push memory. 8192 frames ≈ 170 ms at
 * 48 kHz — long enough to amortise the wasm boundary crossing and short
 * enough that the sum of in-flight scratch (input, resampled, decoder
 * scratch, output) stays under 1 MB per push.
 */
const RENDER_CHUNK_FRAMES = 8192;

/**
 * Cache of wasm decoder instances, keyed by (convention, layout,
 * sampleRate). Constructing a decoder is cheap for stereo but costly
 * for binaural — `HrtfDatabase::synthetic()` allocates 120
 * measurements × ~800 KB of impulse response. Keeping one instance
 * alive means slider drags do NOT rebuild the HRTF DB.
 *
 * Instances are never freed for the process lifetime; there are at most
 * `2 conventions × 2 layouts × 2 sample rates = 8` distinct handles in
 * practice, so the retained wasm memory is bounded.
 */
const decoderCache: Map<string, PanoramaAudioDecoder> = new Map();
let decoderQueue: Promise<void> = Promise.resolve();

export function disposeDecoderCache(): void {
	decoderQueue = decoderQueue.then(() => {
		for (const decoder of decoderCache.values()) decoder.free();
		decoderCache.clear();
	});
}

function getOrCreateDecoder(
	Decoder: new (
		convention: number,
		layout: number,
		sampleRate: number,
	) => PanoramaAudioDecoder,
	convention: number,
	layout: number,
	sampleRate: number,
): PanoramaAudioDecoder {
	const key = `${convention}:${layout}:${sampleRate}`;
	const existing = decoderCache.get(key);
	if (existing) return existing;
	const decoder = new Decoder(convention, layout, sampleRate);
	decoderCache.set(key, decoder);
	return decoder;
}

async function renderStereo(args: RenderStereoArgs): Promise<AudioBuffer> {
	const {
		source,
		poseSource,
		outputLayout,
		targetSampleRate,
		sourceStart,
		sourceEnd,
	} = args;
	const wasm = await loadPanoramaWasm();

	const input = new Input({
		source: mediaInputSourceAdapter.create(source),
		formats: ALL_FORMATS,
	});
	try {
		const audioTrack = await input.getPrimaryAudioTrack();
		if (!audioTrack)
			throw new Error("panorama-audio: source has no audio track");
		if (audioTrack.numberOfChannels !== 4) {
			throw new Error(
				`panorama-audio: expected 4-channel AmbiX, got ${audioTrack.numberOfChannels}`,
			);
		}

		const nativeSampleRate = audioTrack.sampleRate;
		// Overestimate final length so we can allocate the output AudioBuffer
		const durationSeconds = Math.max(0, sourceEnd - sourceStart);
		const outputLength = Math.max(
			1,
			Math.ceil(durationSeconds * targetSampleRate) + RENDER_CHUNK_FRAMES,
		);
		const output = new AudioBuffer({
			numberOfChannels: 2,
			length: outputLength,
			sampleRate: targetSampleRate,
		});

		const decoder = getOrCreateDecoder(
			wasm.PanoramaAudioDecoder,
			CONVENTION_AMBIX,
			layoutToU32(outputLayout),
			targetSampleRate,
		);
		decoder.reset_stream();
		decoder.set_stream_keyframes(
			buildPoseKeyframes({
				poseSource,
				sampleRate: targetSampleRate,
				frames: outputLength,
				startSeconds: sourceStart,
			}),
		);
		const resampler = new wasm.PanoramaResampler4(
			nativeSampleRate,
			targetSampleRate,
		);
		const identityRate = resampler.is_identity();

		// Per-chunk scratch — grown once, reused for every push. All native
		// planes are also reused; the WebCodecs `copyTo` writes straight
		// into these Float32Arrays.
		let nativeCap = 0;
		let nativeW: Float32Array<ArrayBuffer> = new Float32Array(0);
		let nativeY: Float32Array<ArrayBuffer> = new Float32Array(0);
		let nativeZ: Float32Array<ArrayBuffer> = new Float32Array(0);
		let nativeX: Float32Array<ArrayBuffer> = new Float32Array(0);

		const ensureNativeCap = (needed: number) => {
			if (nativeCap >= needed) return;
			nativeCap = Math.max(needed, RENDER_CHUNK_FRAMES);
			nativeW = new Float32Array(nativeCap);
			nativeY = new Float32Array(nativeCap);
			nativeZ = new Float32Array(nativeCap);
			nativeX = new Float32Array(nativeCap);
		};

		let resampledCap = 0;
		let resampledW: Float32Array<ArrayBuffer> = new Float32Array(0);
		let resampledY: Float32Array<ArrayBuffer> = new Float32Array(0);
		let resampledZ: Float32Array<ArrayBuffer> = new Float32Array(0);
		let resampledX: Float32Array<ArrayBuffer> = new Float32Array(0);

		const ensureResampledCap = (needed: number) => {
			if (resampledCap >= needed) return;
			resampledCap = Math.max(needed, RENDER_CHUNK_FRAMES + 64);
			resampledW = new Float32Array(resampledCap);
			resampledY = new Float32Array(resampledCap);
			resampledZ = new Float32Array(resampledCap);
			resampledX = new Float32Array(resampledCap);
		};

		let outL: Float32Array<ArrayBuffer> = new Float32Array(RENDER_CHUNK_FRAMES);
		let outR: Float32Array<ArrayBuffer> = new Float32Array(RENDER_CHUNK_FRAMES);

		let writeCursor = 0;

		// Live matrix trace: every push we ask the decoder for the matrix
		// it just applied at the chunk's tail. Emit at most once per
		// TRACE_STRIDE_SAMPLES of decoded audio so a 1-hour clip yields
		// ~3600 log lines (bounded, greppable, still fine-grained enough
		// to prove per-frame pose changes actually propagate through the
		// wasm multiply — see logCoefficientReport comment).
		const TRACE_STRIDE_SAMPLES = BigInt(targetSampleRate); // ~1 second
		let nextTraceCursor = BigInt(0);

		const pushResampled = (frames: number) => {
			if (frames === 0) return;
			if (outL.length < frames) {
				outL = new Float32Array(frames);
				outR = new Float32Array(frames);
			}
			decoder.push_planar_chunk(
				identityRate
					? nativeW.subarray(0, frames)
					: resampledW.subarray(0, frames),
				identityRate
					? nativeY.subarray(0, frames)
					: resampledY.subarray(0, frames),
				identityRate
					? nativeZ.subarray(0, frames)
					: resampledZ.subarray(0, frames),
				identityRate
					? nativeX.subarray(0, frames)
					: resampledX.subarray(0, frames),
				outL.subarray(0, frames),
				outR.subarray(0, frames),
				frames,
			);
			const cursor = decoder.stream_cursor_samples();
			if (cursor >= nextTraceCursor) {
				const line = decoder.last_chunk_line();
				if (line.length > 0) {
					// eslint-disable-next-line no-console
					console.log(`[panorama-audio] ${line}`);
				}
				nextTraceCursor = cursor + TRACE_STRIDE_SAMPLES;
			}
			const room = Math.min(frames, outputLength - writeCursor);
			if (room > 0) {
				output.copyToChannel(
					new Float32Array(outL.buffer, outL.byteOffset, room),
					0,
					writeCursor,
				);
				output.copyToChannel(
					new Float32Array(outR.buffer, outR.byteOffset, room),
					1,
					writeCursor,
				);
				writeCursor += room;
			}
		};

		// Track decoding — pull one AudioSample at a time; each sample is a
		// short packet worth of frames (typically 1024 for AAC). We buffer
		// samples into `nativeW/Y/Z/X` up to RENDER_CHUNK_FRAMES, then hand
		// off to the resampler + decoder in one shot.
		const sink = new AudioSampleSink(audioTrack);
		let bufFrames = 0;

		const flushToDecoder = () => {
			if (bufFrames === 0) return;
			if (identityRate) {
				pushResampled(bufFrames);
			} else {
				const outCap = resampler.max_output_frames(bufFrames);
				ensureResampledCap(outCap);
				const produced = resampler.process(
					nativeW.subarray(0, bufFrames),
					nativeY.subarray(0, bufFrames),
					nativeZ.subarray(0, bufFrames),
					nativeX.subarray(0, bufFrames),
					resampledW.subarray(0, outCap),
					resampledY.subarray(0, outCap),
					resampledZ.subarray(0, outCap),
					resampledX.subarray(0, outCap),
				);
				pushResampled(produced);
			}
			bufFrames = 0;
		};

		try {
			for await (const sample of sink.samples(sourceStart, sourceEnd)) {
				try {
					if (sample.numberOfChannels !== 4) {
						throw new Error(
							`panorama-audio: expected 4-channel AmbiX, got ${sample.numberOfChannels}`,
						);
					}
					const frameOffset = Math.max(
						0,
						Math.ceil((sourceStart - sample.timestamp) * sample.sampleRate),
					);
					const frameEnd = Math.min(
						sample.numberOfFrames,
						Math.ceil((sourceEnd - sample.timestamp) * sample.sampleRate),
					);
					const sampleFrames = frameEnd - frameOffset;
					if (sampleFrames <= 0) continue;
					// Ensure the native buffers can hold whatever's already
					// there plus this sample.
					ensureNativeCap(bufFrames + sampleFrames);
					sample.copyTo(nativeW.subarray(bufFrames, bufFrames + sampleFrames), {
						planeIndex: 0,
						format: "f32-planar",
						frameOffset,
						frameCount: sampleFrames,
					});
					sample.copyTo(nativeY.subarray(bufFrames, bufFrames + sampleFrames), {
						planeIndex: 1,
						format: "f32-planar",
						frameOffset,
						frameCount: sampleFrames,
					});
					sample.copyTo(nativeZ.subarray(bufFrames, bufFrames + sampleFrames), {
						planeIndex: 2,
						format: "f32-planar",
						frameOffset,
						frameCount: sampleFrames,
					});
					sample.copyTo(nativeX.subarray(bufFrames, bufFrames + sampleFrames), {
						planeIndex: 3,
						format: "f32-planar",
						frameOffset,
						frameCount: sampleFrames,
					});
					bufFrames += sampleFrames;
					if (bufFrames >= RENDER_CHUNK_FRAMES) {
						flushToDecoder();
					}
				} finally {
					sample.close();
				}
			}
			flushToDecoder();

			// End-of-stream: drain the resampler's tail, then hand it to
			// the decoder for one final push. Identity resample path skips
			// this (nothing buffered inside the resampler).
			if (!identityRate) {
				const tailCap = RENDER_CHUNK_FRAMES;
				ensureResampledCap(tailCap);
				const tailFrames = resampler.drain_tail(
					resampledW.subarray(0, tailCap),
					resampledY.subarray(0, tailCap),
					resampledZ.subarray(0, tailCap),
					resampledX.subarray(0, tailCap),
				);
				pushResampled(tailFrames);
			}
		} finally {
			resampler.free();
		}

		return output;
	} finally {
		input.dispose();
	}
}

// ─── Pose keyframe packing ──────────────────────────────────────────────
interface BuildKeyframesArgs {
	poseSource: PoseSource;
	sampleRate: number;
	frames: number;
	startSeconds: number;
}

function buildPoseKeyframes(args: BuildKeyframesArgs): Float32Array {
	const { poseSource, sampleRate, frames, startSeconds } = args;
	// the endpoint keyframe.
	const strideSamples = Math.max(
		1,
		Math.round((KEYFRAME_STRIDE_MS / 1000) * sampleRate),
	);
	const nKeyframes = Math.ceil(frames / strideSamples) + 1;
	const out = new Float32Array(nKeyframes * 4);
	let i = 0;
	for (let j = 0; j < nKeyframes; j++) {
		const sampleIdx = Math.min(j * strideSamples, frames - 1);
		const seconds = sampleIdx / sampleRate;
		const pose = poseSource.poseAtSecond(startSeconds + seconds);
		out[i++] = sampleIdx;
		out[i++] = pose.yawRad;
		out[i++] = pose.pitchRad;
		out[i++] = pose.rollRad;
	}
	return out;
}
