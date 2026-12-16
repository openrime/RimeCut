import type { FrameReadback } from "./readback";

export type AndroidGrantDisposition =
	| "persisted"
	| "ephemeral"
	| "not-persistable";

export type MediaSource =
	| { readonly kind: "file"; readonly file: File }
	| { readonly kind: "native-path"; readonly path: string }
	| { readonly kind: "app-container-path"; readonly path: string }
	| {
			readonly kind: "content-uri";
			readonly uri: string;
			readonly capabilityId: string;
			readonly grantDisposition: AndroidGrantDisposition;
			readonly displayName?: string;
			readonly mimeType?: string;
			readonly size?: number;
	  };

export interface MediaProbeContext {
	readonly id: string;
	readonly source: MediaSource;
	readonly width: number;
	readonly height: number;
	readonly duration: number;
	readonly mediaType: "video" | "image" | "audio";
	readonly videoTrackCount?: number;
	readonly codecString?: string;
}

export interface DecodeStrategy {
	readonly dualTrack?: {
		readonly primary: number;
		readonly secondary: number;
	};
	/** Source color interpretation supplied by the format provider for SDR WebCodecs playback. */
	readonly webSdrColorSpace?: VideoColorSpaceInit;
}

export interface MediaFormatRegistration {
	readonly extensions: readonly string[];
	readonly mimeTypes: readonly string[];
	readonly mediaType: "video" | "image" | "audio";
	readonly container: string;
	readonly presets?: Readonly<Record<string, unknown>>;
}

interface DecodedFrameBase {
	readonly width: number;
	readonly height: number;
	readonly timestamp: number;
	readonly sampleIndex?: number;
	readonly pairedRear?: DecodedFrame | null;
}

export type DecodedFrame =
	| (DecodedFrameBase & {
			readonly kind: "video-frame";
			readonly source: VideoFrame;
	  })
	| (DecodedFrameBase & {
			readonly kind: "external";
			readonly source: CanvasImageSource;
	  })
	| (DecodedFrameBase & {
			readonly kind: "native-texture";
			readonly textureId: string;
	  });

export interface DualTrackFrame {
	readonly primary?: DecodedFrame;
	readonly rear?: DecodedFrame;
}

/**
 * Decoder owner of the live timeline preview. The preview is the surface the
 * timeline prewarms and clocks, so it owns the occurrence-keyed decode
 * sessions; every other surface passes its own token (see
 * `sourceInstanceKey`) and therefore owns a separate decoder session.
 */
export const TIMELINE_SOURCE_OWNER = "";

/** Separator between a decoder owner token and its authored occurrence id.
 * Owner tokens must not contain it; surface namespaces never do. */
const SOURCE_OWNER_SEPARATOR = "|";

/**
 * Decoder-session key for one authored occurrence decoded by one surface.
 *
 * A sample belongs to the surface that consumes its pixels, not to the
 * occurrence alone: the native decoder republishes every sample under one
 * mutable texture per decoder session, so two surfaces that request the same
 * key observe each other's seeks. Front-source and rear/aux requests for the
 * same surface MUST derive their key through this function with the same
 * owner, or a capture at another tick replaces an already-prepared preview's
 * pixels.
 */
export function sourceInstanceKey(owner: string, occurrenceId: string): string {
	return owner
		? `${owner}${SOURCE_OWNER_SEPARATOR}${occurrenceId}`
		: occurrenceId;
}

/** Authored occurrence id inside a `sourceInstanceKey`; identity when unscoped. */
export function occurrenceOfSourceInstanceKey(instanceKey: string): string {
	const separator = instanceKey.lastIndexOf(SOURCE_OWNER_SEPARATOR);
	return separator >= 0 ? instanceKey.slice(separator + 1) : instanceKey;
}

/** Surface owner token inside a `sourceInstanceKey`; "" when unscoped. */
export function sourceOwnerOfInstanceKey(instanceKey: string): string {
	const separator = instanceKey.lastIndexOf(SOURCE_OWNER_SEPARATOR);
	return separator >= 0 ? instanceKey.slice(0, separator) : "";
}

/**
 * A texture the provider already resolved for the current frame and wants the
 * host to upload before its prepare submission runs (for example the rear lens
 * sample). The host assigns it a descriptor; the provider never hands GPU
 * objects to the compositor itself.
 */
export interface PrepareTextureRegistration {
	/** Pass-visible texture id (`auxTextureId` / `frame-aux` resolves through it). */
	readonly id: string;
	/** The exact decoded sample the provider's CPU solve consumed. */
	readonly frame: DecodedFrame;
}

/** Full-resolution, CPU-readable source frames and their presentation timestamps for one analysis operation. */
export interface ExactFrameReader {
	read(timeSeconds: number, videoTrack: 0 | 1): Promise<DecodedFrame | null>;
	close(): Promise<void>;
}

export interface TexturePipelineService {
	/** Ordered presentation timestamps of the primary video track, without decoding. */
	probeFrameTimesUs?(
		source: MediaSource,
		signal?: AbortSignal,
	): Promise<readonly number[]>;
	/** When a track is specified, open only that track for this reader. */
	openExactFrameReader?(
		mediaId: string,
		source: MediaSource,
		videoTrack?: 0 | 1,
	): ExactFrameReader;
	getDualTrackFrame(
		mediaId: string,
		timeSeconds: number,
		instanceKey?: string,
	): DualTrackFrame | null;
	getExactFrame(args: {
		readonly mediaId: string;
		readonly source: MediaSource;
		readonly timeSeconds: number;
		readonly videoTrack?: 0 | 1;
		readonly instanceKey?: string;
	}): Promise<DecodedFrame | null>;
}

export interface MediaPipelineService {
	readonly platform: "web" | "native";
	probe(ctx: MediaProbeContext): Promise<Record<string, unknown>>;
	open(args: {
		readonly mediaId: string;
		readonly source: MediaSource;
		readonly metadata: Readonly<Record<string, unknown>>;
		readonly videoTrackCount?: number;
	}): Promise<readonly DecodeStrategy[]>;
}

export interface CompositorService {
	/**
	 * True when this compositor renders through the native GPU host (Tauri)
	 * rather than WebGPU/WASM. Providers use it only to pick host-specific
	 * resources; the shader/pass contract is identical on both.
	 */
	readonly nativeGpu?: boolean;
	ensureInitialized(size: {
		readonly width: number;
		readonly height: number;
	}): void | Promise<void>;
	/**
	 * Drain in-flight session work and release its GPU allocations on a codec
	 * switch. Keeps the provider reusable: a later ensureInitialized creates
	 * a fresh session on the compatible device. Not permanent disposal.
	 */
	releaseSessionResources?(): Promise<void>;
	getCanvas(): HTMLCanvasElement;
	syncTextures(textures: readonly unknown[]): void;
	render(frame: unknown): void;
	invalidateFrameCache(): void;
	renderLastFrame(): void;
	downsampleLastFrame?(width: number, height: number): OffscreenCanvas | null;
	captureLastFrameBitmap?(
		width: number,
		height: number,
	): Promise<CanvasImageSource | null>;
	downsampleLastFrameRgba?(
		width: number,
		height: number,
	): Promise<Uint8Array | null>;
	downsampleOutputTapRgba?(
		captureId: string,
		width: number,
		height: number,
	): Promise<Uint8Array | null>;
	releaseReadbackTap?(): void;
	renderIndependent?(
		frame: unknown,
		textures: readonly unknown[],
	): Promise<Uint8Array | CanvasImageSource | null>;
	renderIndependentBitmap?(
		frame: unknown,
		textures: readonly unknown[],
		options: { namespace: string; width: number; height: number },
	): Promise<CanvasImageSource | null>;
	releaseIndependentNamespace?(namespace: string): void;
	renderForExport?(frame: unknown, timestampSecs: number): Promise<void>;
	getLastRenderedFrame?(): unknown;
	/**
	 * Release the named GPU resources a provider owns ("" clears all).
	 * `surfaceId` (host surface scope) targets only that surface's copy of the
	 * namespace; without it the reset is occurrence-wide across surfaces.
	 */
	resetProgramResources?(
		namespace?: string,
		surfaceId?: string | null,
	): void | Promise<void>;
	/**
	 * Run provider-declared passes in their own submission against one layer's
	 * source texture and return the readbacks they declared, without presenting
	 * and without touching the frame chain. Providers use this for same-frame
	 * preparation (capture -> CPU solve -> passes) and for post-present
	 * feedback; the pass shapes are the same ones `buildRenderFrame` emits.
	 */
	runProgramPasses?(
		submission: ProgramPassSubmission,
		/** Host-owned textures for this submission; never part of the provider contract. */
		textures?: readonly unknown[],
	): Promise<readonly FrameReadback[]>;
}

/**
 * The host queues the first pass list, the native plugin operation, and the
 * second pass list in that order on the same GPU queue.
 *
 * Each list starts its own compositor pass chain from the submission's
 * original source texture. Carry intermediate results between lists through
 * explicitly named resources.
 */
export interface NativeGpuProgramStep {
	/** Number of passes submitted before invoking the operation. */
	readonly afterPasses: number;
	readonly pluginId: string;
	readonly operation: string;
	readonly namespace: string;
	/** Names of buffers with `nativeInterop: true` on their first declaration. */
	readonly buffers: readonly string[];
}

/** One provider pass list submitted outside the frame chain. */
export interface ProgramPassSubmission {
	/** Occurrence key whose source texture the passes see as `frame-source`. */
	readonly instanceKey: string;
	/** Host submission index this work belongs to. */
	readonly frameIndex: number;
	readonly sourceTextureId: string;
	readonly sourceWidth: number;
	readonly sourceHeight: number;
	/** Secondary (rear) texture, bound as `frame-aux` when present. */
	readonly auxTextureId?: string;
	/** Data-only pass records, identical to `buildRenderFrame` output. */
	readonly passes: readonly Readonly<Record<string, unknown>>[];
	/** Native-only queue handoff. Both pass lists must omit readbacks. */
	readonly nativeGpuStep?: NativeGpuProgramStep;
}

export type StabilizerMode = "offline" | "online" | "semi-online";

export interface StabilizerCorrectionOptions {
	readonly readoutTimeMs: number;
	readonly sourceDevice?: string;
	readonly targetBasis?: readonly [number, number, number, number];
	/** Selects the offline or causal correction path. */
	readonly mode?: StabilizerMode;
	/** Selects a causal correction provider when one is registered. */
	readonly online?: boolean;
}

export interface RollingShutterCorrectionOptions
	extends StabilizerCorrectionOptions {
	readonly direction: number;
	readonly sampleCount: number;
	/** Output pose used by every source-row correction. Defaults to the smoothed frame pose. */
	readonly target?: "smoothed" | "frame-center";
}

/** WXYZ basis rotations. q_NED_from_FRD = referenceToNed × q_source × bodyFromFrd.
 * NED heading is relative unless the source provides a geographic reference.
 * These are coordinate definitions, never panorama optical calibration or ORIO.
 */
export interface SourceOrientationFrame {
	readonly referenceToNed: readonly [number, number, number, number];
	readonly bodyFromFrd: readonly [number, number, number, number];
}

export interface StabilizerService {
	/**
	 * Whether the Worker preview can reproduce this service's corrections.
	 *
	 * The Worker realm cannot reach the plugin registry: it resolves gyro
	 * stabilization through injected public providers only. A service whose
	 * active engine is not reproducible there (e.g. a premium fusion
	 * pipeline with a different default integration method) must return
	 * `false` so the preview routes gyro-enabled elements to the main
	 * thread; otherwise the same frame would render with two divergent
	 * integration bases across render paths.
	 *
	 * Optional with a `true` default: the public baseline engine is
	 * reproducible in the Worker.
	 */
	supportsWorkerPreview?(): boolean;
	prepare(
		assetId: string,
		mediaAsset: Readonly<Record<string, unknown>>,
		params?: Readonly<Record<string, unknown>>,
	): Promise<void>;
	/** Camera/body-to-gravity-reference orientation, not the stabilization correction. */
	getSourceOrientation?(
		assetId: string,
		timestampUs: number,
		options: StabilizerCorrectionOptions,
	): readonly [number, number, number, number] | undefined;
	/** Isolated, configuration-scoped source pose; does not modify the video's live session. */
	sampleSourcePose?(
		assetId: string,
		mediaAsset: Readonly<Record<string, unknown>>,
		params: Readonly<Record<string, unknown>>,
		timestampUs: number,
	): Promise<{
		orientation: readonly [number, number, number, number];
		/** Missing means the producer's quaternion frame is unknown; do not label it FRD. */
		sourceFrame?: SourceOrientationFrame;
		correction?: readonly [number, number, number, number];
	} | null>;
	getCorrection(
		assetId: string,
		timestampUs: number,
		options: StabilizerCorrectionOptions,
	): [number, number, number, number] | undefined;
	getRollingShutterCorrections(
		assetId: string,
		timestampUs: number,
		options: RollingShutterCorrectionOptions,
	): number[] | undefined;
}

export const nullStabilizerService: StabilizerService = {
	prepare: async () => {},
	getCorrection: () => undefined,
	getRollingShutterCorrections: () => undefined,
};
