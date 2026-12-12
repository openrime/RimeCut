import type { MediaSource } from "@rimecut/api";
import { TICKS_PER_SECOND } from "@/lib/wasm";
import { EXPORT_AUDIO_BITRATE } from "@/lib/export/bitrate";
import { buildExportVideoEncoderConfig } from "@/lib/export/encoder";
import { floatToFrameRate } from "@/lib/fps/utils";
import type { SourceRange } from "@/lib/templates/pack-ranges";
import { mapTime } from "@/lib/templates/pack-ranges";

/**
 * Range-transcoding of template media assets through the same encoder
 * pipeline the scene exporter uses.
 *
 * Template archives package only the timeline-used source ranges, encoded
 * fresh — never the raw source file. An 8 GB panorama split to its first
 * 30 s must yield a ~30 s MP4, and source bytes are pulled as decoded
 * samples through mediabunny sinks (never materialized whole in the JS heap).
 *
 * Mirrors `SceneExporter.export`'s sample-level path: `VideoSampleSource`/
 * `AudioSampleSource` driven by the shared bitrate ladder
 * (`buildExportVideoEncoderConfig`), `EXPORT_AUDIO_BITRATE`, the
 * AAC/Opus `resolveAudioCodec` probe and `prefer-hardware`. Encoded chunks
 * stream straight into the caller's sink with backpressure — no buffer
 * proportional to the output ever exists.
 */

const SECONDS_PER_TICK = 1 / TICKS_PER_SECOND;
const STREAM_TARGET_CHUNK_SIZE = 16 * 1024 * 1024;

/** Export-quality preset for template media. Template media is re-applied,
 * not re-watched: "balanced" keeps the archive small without wrecking
 * re-edit quality after a template is applied. */
const TEMPLATE_PACK_QUALITY = "balanced" as const;

/** Same default the scene exporter uses when the export dialog passes none. */
const TEMPLATE_PACK_FORMAT = "mp4" as const;

export interface RangeEncodeParams {
	/** The asset's original media source (streamed, not materialized). */
	source: MediaSource;
	/** Packed, disjoint, sorted source ranges to keep. */
	ranges: SourceRange[];
	/** Receives encoded MP4 bytes in order; must be consumed fully. */
	onChunk: (chunk: Uint8Array) => Promise<void>;
	/** Per-asset encode progress, 0..1 over the packed timeline. */
	onProgress?: (fraction: number) => void;
}

export interface RangeEncodeResult {
	/** Packed timeline length in MediaTime ticks. */
	durationTicks: number;
	/** Whether an audio track was written into the encoded MP4. */
	hasAudio: boolean;
}

/** Frame rate fallback when the source track exposes no packet stats. */
const FALLBACK_FPS = 30;

/**
 * Transcodes the packed ranges of one media asset to MP4 (video + audio),
 * streaming encoded chunks to `onChunk`. Resolves once the MP4 is finalized.
 *
 * Ranges must be sorted and disjoint (mergeRanges output). Kept samples are
 * retimestamped onto a gapless packed timeline; samples outside all ranges
 * are never decoded (per-range `samples(start, end)` iteration).
 */
export async function encodeTemplateMediaRanges({
	source,
	ranges,
	onChunk,
	onProgress,
}: RangeEncodeParams): Promise<RangeEncodeResult> {
	if (ranges.length === 0) throw new Error("No ranges to encode");

	const mediabunny = await import("mediabunny");
	const {
		Input,
		Output,
		Mp4OutputFormat,
		StreamTarget,
		ALL_FORMATS,
		VideoSampleSink,
		AudioSampleSink,
		VideoSampleSource,
		AudioSampleSource,
	} = mediabunny;
	const { mediaInputSourceAdapter } = await import("@/lib/media/input-source");

	const input = new Input({
		source: mediaInputSourceAdapter.create(source),
		formats: ALL_FORMATS,
	});

	const writable = new WritableStream<{
		type: "write";
		data: Uint8Array;
		position: number;
	}>({
		async write(chunk) {
			await onChunk(chunk.data);
		},
	});
	const output = new Output({
		format: new Mp4OutputFormat(),
		target: new StreamTarget(writable, {
			chunked: true,
			chunkSize: STREAM_TARGET_CHUNK_SIZE,
		}),
	});

	const videoTrack = await input.getPrimaryVideoTrack();
	const audioTrack = await input.getPrimaryAudioTrack();

	let videoSource: InstanceType<typeof VideoSampleSource> | null = null;
	let audioSource: InstanceType<typeof AudioSampleSource> | null = null;
	let resample: {
		width: number;
		height: number;
		canvas: OffscreenCanvas | null;
	} | null = null;

	if (videoTrack) {
		if (!(await videoTrack.canDecode())) {
			throw new Error(
				`Template media video track cannot be decoded (${source.kind})`,
			);
		}
		const fps = await sourceFrameRate(videoTrack);
		// Template encode must be self-healing: a WebView's hardware encoder
		// may reject the export-grade config for exotic inputs (observed:
		// 2880x2880 panorama at avc1 level 5.1). Walk a fallback ladder —
		// same dimensions with decaying bitrate first, then progressively
		// downscaled resampling — probing `isConfigSupported` before use.
		const plan = await pickTemplateEncodePlan({
			width: videoTrack.displayWidth,
			height: videoTrack.displayHeight,
			fps,
		});
		resample =
			plan.width !== videoTrack.displayWidth ||
			plan.height !== videoTrack.displayHeight
				? { width: plan.width, height: plan.height, canvas: null }
				: null;
		videoSource = new VideoSampleSource({
			codec: "avc",
			bitrate: plan.bitrate,
			fullCodecString: plan.codecString,
			hardwareAcceleration: "prefer-hardware",
		});
		output.addVideoTrack(videoSource);
	}
	if (audioTrack) {
		if (!(await audioTrack.canDecode())) {
			throw new Error(
				`Template media audio track cannot be decoded (${source.kind})`,
			);
		}
		audioSource = new AudioSampleSource({
			codec: await resolveAudioCodec(audioTrack.sampleRate),
			bitrate: EXPORT_AUDIO_BITRATE,
		});
		output.addAudioTrack(audioSource);
	}
	if (!videoSource && !audioSource) {
		throw new Error("Template media has no decodable tracks");
	}
	await output.start();

	// Packed-timeline retimestamping: per-range sample iteration keeps
	// decode strictly inside used ranges; each kept sample's source time
	// maps through mapTime (gaps subtracted) onto the packed timeline.
	const packedTicks = ranges.reduce(
		(sum, range) => sum + (range.end - range.start),
		0,
	);
	const reportProgress = (packedSec: number) => {
		onProgress?.(
			Math.min(1, (packedSec * TICKS_PER_SECOND) / Math.max(1, packedTicks)),
		);
	};

	if (videoSource && videoTrack) {
		const sink = new VideoSampleSink(videoTrack);
		for (const range of ranges) {
			const startSec = range.start * SECONDS_PER_TICK;
			const endSec = range.end * SECONDS_PER_TICK;
			for await (const sample of sink.samples(startSec, endSec)) {
				const packed =
					mapTime(sample.timestamp * TICKS_PER_SECOND, ranges) *
					SECONDS_PER_TICK;
				reportProgress(packed);
				if (resample) {
					await addResampled(videoSource, sample, packed, resample);
					continue;
				}
				sample.setTimestamp(packed);
				await videoSource.add(sample);
			}
		}
		videoSource.close();
	}
	if (audioSource && audioTrack) {
		const sink = new AudioSampleSink(audioTrack);
		for (const range of ranges) {
			const startSec = range.start * SECONDS_PER_TICK;
			const endSec = range.end * SECONDS_PER_TICK;
			for await (const sample of sink.samples(startSec, endSec)) {
				const packed =
					mapTime(sample.timestamp * TICKS_PER_SECOND, ranges) *
					SECONDS_PER_TICK;
				reportProgress(packed);
				sample.setTimestamp(packed);
				await audioSource.add(sample);
			}
		}
		audioSource.close();
	}

	const packedSec = ranges.reduce(
		(sum, range) => sum + (range.end - range.start) * SECONDS_PER_TICK,
		0,
	);
	await output.finalize();
	input.dispose();

	return {
		durationTicks: Math.round(packedSec * TICKS_PER_SECOND),
		hasAudio: !!audioTrack,
	};
}

/** AAC when the environment can encode it, Opus otherwise — the scene
 * exporter's probe, restated for the sample-level path. */
async function resolveAudioCodec(sampleRate: number): Promise<"aac" | "opus"> {
	if (typeof AudioEncoder === "undefined") return "opus";
	const { supported } = await AudioEncoder.isConfigSupported({
		codec: "mp4a.40.2",
		sampleRate,
		numberOfChannels: 2,
		bitrate: EXPORT_AUDIO_BITRATE,
	});
	return supported ? "aac" : "opus";
}

/** Nominal fps for the bitrate ladder, snapped to standard frame rates. */
async function sourceFrameRate(
	track: import("mediabunny").InputVideoTrack,
): Promise<{ numerator: number; denominator: number }> {
	const stats = await track.computePacketStats();
	return floatToFrameRate(stats.averagePacketRate ?? FALLBACK_FPS);
}

/** Chosen encoder setup after probing the environment's actual support. */
export interface TemplateEncodePlan {
	codecString: string;
	bitrate: number;
	width: number;
	height: number;
}

/** Bitrate decay factors tried before any resolution drop. */
const BITRATE_DECAY = [1, 0.5, 0.25] as const;

/** Long-edge caps tried (source aspect preserved), in order. */
const RESAMPLE_LONG_EDGE = [2560, 1920, 1280] as const;

/**
 * Probes the environment for the first supported template-pack encoder
 * config: export-grade config at the source dimensions with decaying
 * bitrate, then progressively downscaled long-edge caps. `isConfigSupported`
 * is cheap (no encoder instantiation); the first hit wins.
 */
export async function pickTemplateEncodePlan({
	width,
	height,
	fps,
}: {
	width: number;
	height: number;
	fps: { numerator: number; denominator: number };
}): Promise<TemplateEncodePlan> {
	if (typeof VideoEncoder === "undefined") {
		throw new Error("VideoEncoder is unavailable; cannot encode templates");
	}
	const attempts: Array<{ width: number; height: number }> = [
		{ width, height },
		...RESAMPLE_LONG_EDGE.filter((edge) => edge < Math.max(width, height)).map(
			(edge) => scaleToLongEdge(width, height, edge),
		),
	];
	const failures: string[] = [];
	for (const attempt of attempts) {
		const base = buildExportVideoEncoderConfig({
			format: TEMPLATE_PACK_FORMAT,
			quality: TEMPLATE_PACK_QUALITY,
			width: attempt.width,
			height: attempt.height,
			fps,
		});
		for (const factor of BITRATE_DECAY) {
			const bitrate = Math.max(1, Math.round((base.bitrate ?? 1) * factor));
			const { supported } = await VideoEncoder.isConfigSupported({
				codec: base.codec,
				width: attempt.width,
				height: attempt.height,
				bitrate,
				hardwareAcceleration: "prefer-hardware",
			});
			if (supported) {
				return {
					codecString: base.codec,
					bitrate,
					width: attempt.width,
					height: attempt.height,
				};
			}
			failures.push(
				`${base.codec} @${attempt.width}x${attempt.height} ${bitrate}bps`,
			);
		}
	}
	throw new Error(
		`No supported template encoder configuration (tried ${failures.length} variants; first: ${failures[0]})`,
	);
}

function scaleToLongEdge(
	width: number,
	height: number,
	longEdge: number,
): { width: number; height: number } {
	const scale = longEdge / Math.max(width, height);
	// H.264 macroblock alignment keeps hardware encoders happy.
	const align = (n: number) => Math.max(2, Math.round((n * scale) / 2) * 2);
	return { width: align(width), height: align(height) };
}

/** Draws the decoded frame onto a persistent resample canvas and feeds the
 * re-timestamped downscaled sample; the source sample is always closed. */
async function addResampled(
	videoSource: InstanceType<typeof import("mediabunny").VideoSampleSource>,
	sample: import("mediabunny").VideoSample,
	packedSec: number,
	target: { width: number; height: number; canvas: OffscreenCanvas | null },
): Promise<void> {
	if (!target.canvas) {
		target.canvas = new OffscreenCanvas(target.width, target.height);
	}
	const context = target.canvas.getContext("2d");
	if (!context) {
		sample.close();
		throw new Error("Resample canvas 2d context unavailable");
	}
	sample.draw(context, 0, 0, target.width, target.height);
	const { VideoSample } = await import("mediabunny");
	const resampled = new VideoSample(target.canvas, {
		timestamp: packedSec,
		duration: sample.duration,
	});
	sample.close();
	await videoSource.add(resampled);
	resampled.close();
}
