/**
 * Pipeline initialization for single- AND dual-track video.
 *
 * F0.4: PairedProducer is the ONLY code path. Dual-track panorama videos
 * (`.insv` / `.osv` / `.360`) must pass `verifyPairedInvariant`; any file
 * whose two tracks violate the hardware sync guarantee throws immediately.
 * There is no legacy `FrameProducer × 2` fallback.
 *
 *   single: track0 → PairedDemuxerBackend → PairedProducer
 *   dual:   track0+track1 → PairedDemuxerBackend → PairedProducer
 */

import type { Input, InputVideoTrack } from "mediabunny";
import type { MediaSource } from "@rimecut/api";
import { ensureProresDecoder } from "@rimecut/provider-web-codec/prores";
import { probeGpuMemoryBudget } from "./gpu-budget";
import { PairedDemuxerBackend } from "./paired-demuxer-backend";
import { PairedProducer } from "./paired-producer";
import { NativeProducer } from "./native-producer";

export interface Pipeline {
	producer: PairedProducer | NativeProducer;
	frameRate: number;
	frameCount: number;
	isDualTrack: boolean;
	/** Container-level clockwise rotation (0, 90, 180, 270). */
	rotation: number;
}

/** Build a native-decoder pipeline (no mediabunny/WebCodecs). Returns null
 * when the source is not addressable by the native codec (web builds). */
export function initNativePipeline(options: {
	mediaId: string;
	path: string;
	source?: MediaSource;
	pluginId?: string;
	onFrameAvailable?: () => void;
	initialTime?: number;
}): { pipeline: Pipeline; ready: Promise<void> } | null {
	const producer = new NativeProducer({
		mediaId: options.mediaId,
		path: options.path,
		source: options.source,
		pluginId: options.pluginId,
		onFrameAvailable: options.onFrameAvailable,
	});
	return {
		pipeline: {
			producer,
			frameRate: producer.frameRate,
			frameCount: producer.frameCount,
			isDualTrack: false,
			rotation: 0,
		},
		ready: producer.init(options.initialTime ?? null).catch(async (error) => {
			await producer.release();
			throw error;
		}),
	};
}

/**
 * Build the pipeline from an opened mediabunny Input.
 *
 * Errors:
 *   - `No video track found` — the container has zero video tracks.
 *   - `Track 0 codec not decodable: <codec>` — track0 can't be decoded.
 *   - `PAIRED_INVARIANT degraded: ...` — two tracks fail the hardware sync
 *     check; the caller must reject the file.
 */
export async function initPipeline({
	input,
	videoTrack,
	webSdrColorSpace,
	onFrameAvailable,
	cloneOutputFrames = false,
	initialTime,
	onFatalDecoderError,
}: {
	input: Input;
	videoTrack?: 0 | 1;
	webSdrColorSpace?: VideoColorSpaceInit;
	onFrameAvailable?: () => void;
	cloneOutputFrames?: boolean;
	/**
	 * Source seconds for the first activation of this clip instance. The
	 * demuxer opens at its preceding keyframe before playback starts; this is
	 * initialization, not a playback seek.
	 */
	initialTime?: number;
	/** See PairedProducer constructor. */
	onFatalDecoderError?: (err: DOMException) => void;
}): Promise<Pipeline> {
	// P2.1: detect GPU memory class before constructing PairedProducer so
	// computeFifoCap uses the probed budget (cached after the first call).
	await probeGpuMemoryBudget();
	ensureProresDecoder();

	const videoTracks = await input.getVideoTracks();
	if (videoTracks.length === 0) {
		throw new Error("No video track found");
	}

	const track0 = videoTracks[videoTrack ?? 0];
	if (!track0) throw new Error(`No video track at index ${videoTrack}`);
	const canDecode0 = await track0.canDecode();
	if (!canDecode0) {
		throw new Error(`Track 0 codec not decodable: ${track0.codec}`);
	}

	const secondary =
		videoTrack === undefined &&
		videoTracks.length >= 2 &&
		(await videoTracks[1].canDecode())
			? videoTracks[1]
			: null;

	const frameRate = await estimateFrameRate(track0);

	const config0 = await track0.getDecoderConfig();
	if (!config0) {
		throw new Error(`No decoder config for track 0 (codec ${track0.codec})`);
	}

	let config1: VideoDecoderConfig | null = null;
	if (secondary !== null) {
		const secondaryConfig = await secondary.getDecoderConfig();
		if (!secondaryConfig) {
			throw new Error(
				`No decoder config for track 1 (codec ${secondary.codec})`,
			);
		}
		config1 = configureWebTrack(secondaryConfig, webSdrColorSpace);
	}

	// PAIRED_INVARIANT (§0.3): dual-track candidates must pass verification.
	// On "degraded" the backend's create() returns the sentinel string; we
	// promote it to an error so the caller can surface it to the user.
	const backend = await PairedDemuxerBackend.create(track0, secondary);
	if (backend === "degraded") {
		throw new Error(
			"PAIRED_INVARIANT degraded: dual-track PTS/keyframe/framecount " +
				"mismatch. This container has two video tracks that do not " +
				"originate from the same encoder session. If it is a manually " +
				"muxed file, remux each track as a separate mp4.",
		);
	}

	const producer = new PairedProducer(
		backend,
		configureWebTrack(config0, webSdrColorSpace),
		config1,
		frameRate,
		onFrameAvailable,
		cloneOutputFrames,
		onFatalDecoderError,
	);
	await producer.init(initialTime ?? null);

	console.log(
		`[init-pipeline] pipeline ready: ${backend.frameCount} frames, ` +
			`${frameRate.toFixed(1)}fps, ${
				backend.isDualTrack ? "dual" : "single"
			}-track`,
	);

	return {
		producer,
		frameRate,
		frameCount: backend.frameCount,
		isDualTrack: backend.isDualTrack,
		rotation: track0.rotation,
	};
}

export function configureWebTrack(
	config: VideoDecoderConfig,
	webSdrColorSpace: VideoColorSpaceInit | undefined,
): VideoDecoderConfig {
	// The bundled DOM types predate the WebCodecs HDR identifiers.
	const transfer: string | null | undefined = config.colorSpace?.transfer;
	const useSdrColorSpace =
		webSdrColorSpace && transfer !== "pq" && transfer !== "hlg";
	return {
		...config,
		hardwareAcceleration: "prefer-hardware",
		...(useSdrColorSpace
			? { colorSpace: { ...config.colorSpace, ...webSdrColorSpace } }
			: {}),
	};
}

async function estimateFrameRate(track: InputVideoTrack): Promise<number> {
	try {
		const stats = await track.computePacketStats(100);
		if (stats.averagePacketRate > 0) {
			return stats.averagePacketRate;
		}
	} catch {
		// fall through
	}
	return 30;
}
