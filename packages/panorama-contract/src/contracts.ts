/**
 * Public capability contracts published by @rimecut/plugin-panorama.
 *
 * Phase 0.3 (docs/rimecut-refactor.md §5.1, §6.2, §14.1.3) publishes
 * `compute.panorama.stitch/v1` as the seam that both the built-in Direct
 * stitcher and the Adaptive pipeline eventually satisfy. Phase 0.5 will
 * lift them into standalone `provider-panorama-direct` (open candidate)
 * and `provider-rimeflow-panorama-adaptive` (Premium) packages without changing
 * the framework's shader/render-injection call sites.
 *
 * The contract is deliberately shader-oriented: a provider registers its
 * WGSL shaders at plugin init and, per rendered frame, emits one or more
 * pre-transform passes carrying opaque `packedParams` + `packedCalibration`
 * buffers. The compositor plumbs these straight through to the shader
 * bindings without inspecting them, so providers own their packed layout
 * (the layout in `packDirectParams` is Direct's; Adaptive uses its own).
 */

import type { DualLensCalibration } from "@rimecut/media-telemetry";

// Resolve @rimecut/api so the module augmentation below can register
// `compute.panorama.stitch/v1` without importing a runtime value.
import type {
	CodecBackendPreference,
	FrameReadback,
	NativeGpuProgramStep,
	RimeCutPlatform,
	ShaderBindingDecl,
	ShaderStage,
} from "@rimecut/api";

/**
 * Static per-asset calibration blob. `kind` identifies the projection
 * model so the compositor can pick the matching sampler routine inside
 * the WGSL; `packed` is provider-defined and opaque to the framework.
 * Direct's layout is emitted by `packDirectCalibration`; Adaptive
 * layers additional temporal-mesh data through its own passes.
 */
export interface PanoramaCalibrationInput {
	readonly sourceDevice?: string;
	readonly dualLens?: DualLensCalibration;
}

export interface PanoramaCalibration {
	/** Optional high-order INSV optics for the optical-flow projector. */
	readonly insvOmniV6?: DualLensCalibration["insvOmniV6"];
	readonly kind: "equirectangular" | "equidistant" | "mei" | "double-sphere";
	readonly packed: readonly number[];
}

/** Shared output semantics; providers with historical output formulas are incompatible. */
export const PANORAMA_OUTPUT_CAMERA_CONTRACT =
	"unified-sphere-hfov-erp-avm-bowl";

/**
 * Per-frame projection state supplied by the framework. Providers
 * translate this into their own packed uniform layout.
 */
export interface PanoramaProjectionRequest {
	readonly mode: "little-planet" | "erp" | "avm";
	readonly fov: number;
	readonly distortion: number;
	readonly pan: number;
	readonly tilt: number;
	readonly roll: number;
	/** Horizontal distance behind the camera centre for the AVM bowl, in metres. */
	readonly avmDistance?: number;
	/** Smoothed IMU correction quaternion `[w, x, y, z]`, when a stabilizer is active. */
	readonly stabilizationQuaternion?: readonly [number, number, number, number];
	/**
	 * Rolling-shutter row corrections packed as consecutive quaternions
	 * (length is a multiple of 4). Present when the source is
	 * rolling-shutter and the stabilizer emitted per-row poses.
	 */
	readonly rollingShutterCorrections?: readonly number[];
	readonly rollingShutterAxis?: number;
	readonly rollingShutterOffset?: number;
}
/** Stable compositor tap carrying the stitched ERP before view projection. */
/** Host-only capture marker. The suffix identifies the decoded rear sample. */
export const PANORAMA_SPHERE_SOURCE_PREFIX = "panorama-sphere-source:";

export const PANORAMA_INTERMEDIATE_ERP_OUTPUT_TAP_ID =
	"compute.panorama.intermediate-erp/v1";

/** Where a pass reads a texture or buffer from. */
export type PanoramaResourceRef =
	| { readonly kind: "named"; readonly id: string }
	| { readonly kind: "tap"; readonly id: string }
	| { readonly kind: "frame-source" }
	| { readonly kind: "frame-aux" };

/** A value for a declared storage binding. */
export type PanoramaStorageValue =
	| { readonly kind: "inline"; readonly data: readonly number[] }
	| { readonly kind: "named"; readonly id: string }
	| { readonly kind: "tap"; readonly id: string };

/** A named GPU resource the pass needs before it runs. */
export type PanoramaResourceDecl =
	| {
			readonly kind: "texture";
			readonly id: string;
			readonly width: number;
			readonly height: number;
			readonly format?: "rgba16float" | "rgba8unorm" | "r8unorm" | "r32float";
			/** Keep across frames until provider reset/dispose. */
			readonly persistent?: boolean;
	  }
	| {
			readonly kind: "buffer";
			readonly id: string;
			readonly sizeBytes: number;
			readonly persistent?: boolean;
			readonly zeroInitialize?: boolean;
			/** Allocate for native plugin access. Set on the first declaration. */
			readonly nativeInterop?: boolean;
	  };

export type PanoramaPassTarget =
	| { readonly kind: "texture"; readonly id: string }
	| { readonly kind: "buffer"; readonly id: string };

export interface PanoramaPassTextureBinding {
	readonly group: number;
	readonly binding: number;
	readonly texture: PanoramaResourceRef;
}

export interface PanoramaPassStorageBinding {
	readonly group: number;
	readonly binding: number;
	readonly buffer: PanoramaStorageValue;
}

/** Caller-declared readback extent; the host never assumes a plane layout. */
export interface PanoramaReadbackSpec {
	readonly id: string;
	readonly source: PanoramaResourceRef;
	readonly offset?: number;
	readonly size?: number;
	/** Unpadded row length in bytes for texture sources. */
	readonly bytesPerRow?: number;
	readonly format?: "raw" | "r8" | "f32";
}

export interface PanoramaPassCopy {
	readonly source: PanoramaResourceRef;
	readonly target: PanoramaPassTarget;
	readonly offset?: number;
}

export interface PanoramaPassClear {
	readonly target: PanoramaPassTarget;
	readonly color?: readonly [number, number, number, number];
	readonly value?: number;
}

/** Execution kind of a submitted pass. */
export type PanoramaPassOp =
	| "render"
	| "compute"
	| "copy"
	| "clear"
	| "readback";

/** Generic program fields every provider may attach to a pass. */
export interface PanoramaProgramPassFields {
	/** Offsets for the primary and rear luma weights in packedParams. */
	readonly frameLumaWeights?: readonly [number, number];
	readonly op?: PanoramaPassOp;
	/** Resource namespace; ids are scoped to it. */
	readonly namespace?: string;
	/** Workgroup counts; required when `op` is `compute`. */
	readonly dispatch?: readonly [number, number, number];
	readonly textures?: readonly PanoramaPassTextureBinding[];
	readonly storage?: readonly PanoramaPassStorageBinding[];
	readonly resources?: readonly PanoramaResourceDecl[];
	readonly target?: PanoramaPassTarget;
	readonly copy?: PanoramaPassCopy;
	readonly clear?: PanoramaPassClear;
	readonly readback?: PanoramaReadbackSpec;
}

/**
 * One shader pass the compositor should schedule for this frame.
 * `packedParams` binds to the shader's `EffectUniforms.params` array;
 * `packedCalibration` (when present) binds to the storage buffer at
 * group 1 binding 1 (see `PANORAMA_CORE_WGSL`).
 */
export interface PanoramaStitchPass extends PanoramaProgramPassFields {
	readonly shader: string;
	readonly packedParams: readonly number[];
	readonly packedCalibration?: readonly number[];
	/** Stable compositor output tap receiving this pass result. */
	readonly captureId?: string;
}

/** One WGSL shader a provider needs the compositor to preload. */
export interface PanoramaShaderRegistration {
	readonly id: string;
	readonly wgslSource: string;
	/** This shader is used only by standalone program submissions. */
	readonly onProgramPass?: true;
	readonly stage?: ShaderStage;
	readonly entryPoint?: string;
	readonly bindings?: readonly ShaderBindingDecl[];
	/** True when the shader consumes the secondary (rear-lens) texture binding. */
	readonly withSecondary?: boolean;
	/** True when the shader needs the read-only calibration storage binding. */
	readonly requiresStorage?: boolean;
}

/**
 * Rolling-shutter data a per-frame stitch context carries so a
 * runtime provider can emit its own rolling-shutter-aware passes
 * without re-fetching the stabilizer.
 */
export interface PanoramaFrameRollingShutter {
	readonly sampleCount: number;
	readonly corrections: readonly number[];
	readonly axis: 0 | 1;
}

/**
 * Per-runtime frame inputs for asynchronous preparation. Deliberately flat and
 * JSON-serialisable: the framework never inspects what a provider computes.
 */
export interface PanoramaStitchFrameContext {
	readonly stitchMode?: string;
	readonly instanceKey: string;
	readonly sourcePtsUs: number;
	readonly rearPtsUs?: number;
	readonly sourceTextureId: string;
	readonly sourceWidth: number;
	readonly sourceHeight: number;
	readonly auxTextureId?: string;
	readonly auxTextureWidth?: number;
	readonly auxTextureHeight?: number;
	readonly calibrationHash: string;
	readonly calibration: readonly number[];
	/** Structured gyro output shared with Direct — never re-derived from
	 * packed uniform layouts (layout coupling is exactly the divergence
	 * bug this field eliminates). */
	readonly stabilizationQuaternion?: readonly [number, number, number, number];
	readonly rollingShutter?: PanoramaFrameRollingShutter;
	readonly colorCorrectionEnabled?: boolean;
	readonly colorCorrectionMethod?: string;
	readonly softAlphaMaskEnabled?: boolean;
	readonly projection?: PanoramaProjectionRequest;
	readonly outputWidth?: number;
	readonly outputHeight?: number;
}

/**
 * A runtime provider's live handle. `initRuntime()` returns this once per
 * session; `stitchModes` drives the mode picker, `prepareFrame` runs the
 * shared async preparation, and `reset`/`dispose` release provider state.
 */
export interface PanoramaStitchRuntime {
	/** Stitch-mode literals this runtime accepts (e.g. `"nn-features"`). */
	readonly stitchModes: readonly string[];
	isAvailable(): boolean;
	/**
	 * Shared async preparation, run before this frame's passes are resolved.
	 * Use `ctx.submitPreparePasses` to read GPU data during preparation.
	 */
	prepareFrame?(ctx: PanoramaStitchPrepareContext): void | Promise<void>;
	/** Capture one buffered successor without changing the presented-frame state. */
	prefetchCapture?(
		ctx: PanoramaStitchPrepareContext,
		capture: {
			readonly id: number;
			readonly slot: 0 | 1;
			readonly signal: AbortSignal;
		},
	): Promise<void>;
	/** Seek/mode change: drop provider state and host GPU resources. */
	reset?(): void | Promise<void>;
	/**
	 * Seek/mode change for one host instance: drop only that instance's
	 * provider state and host GPU resources, leaving sibling instances'
	 * prepared frames untouched. Runtimes that share host resources between
	 * instances should implement this; hosts fall back to `reset`. When
	 * `surfaceId` is supplied, only that surface's session of the instance is
	 * dropped; without it the reset is occurrence-wide.
	 */
	resetInstance?(
		instanceKey: string,
		surfaceId?: string | null,
	): void | Promise<void>;
	/**
	 * Presented-frame feedback, dispatched after the compositor presents a
	 * frame. Providers that validate or adapt against the shown result do
	 * their pass submission here; Direct registers no handler.
	 */
	onFramePresented?(frame: PanoramaPresentedFrame): void | Promise<void>;
	/**
	 * Host surface teardown. The host is discarding this surface's GPU
	 * resources; the runtime must cancel/drain that surface's in-flight work,
	 * delete every session keyed by `surfaceId`, and release the provider
	 * resources scoped to it. Called at most once per live surface; sibling
	 * surfaces and occurrence-wide state must stay untouched.
	 */
	releaseSurface?(surfaceId: string): void | Promise<void>;
	dispose(): void | Promise<void>;
}

/** Everything the shared async preparation stage supplies. */
export interface PanoramaStitchPrepareContext {
	/** This Worker preview can run storage-buffer compute on its decoded frames. */
	readonly workerGpuPrograms?: boolean;
	/** Host identity of the optional earlier capture. The provider still verifies inputs. */
	readonly prefetchedCaptureId?: number;
	/** Opens the other slot after this frame's capture has completed. */
	readonly onCaptureReady?: (slot: 0 | 1, orderedPlayback?: boolean) => void;
	/** Decoded primary and rear samples for this preparation. Borrowed until prepare returns. */
	readonly decodedStereoFrames?: readonly [VideoFrame, VideoFrame];
	readonly instanceKey: string;
	/**
	 * Host surface this frame belongs to (preview, project cover, export,
	 * nested capture). Two surfaces preparing the same occurrence share
	 * `instanceKey` but never this value; per-surface provider state must be
	 * keyed by it.
	 */
	readonly surfaceId?: string;
	readonly localTime: number;
	readonly elementLocalTime: number;
	readonly sourceTextureId: string;
	readonly sourcePtsUs: number;
	readonly sourceWidth: number;
	readonly sourceHeight: number;
	readonly requestedStitchMode: string;
	/** Host submission index. */
	readonly frameIndex: number;
	/**
	 * Run passes for THIS frame in their own submission and return the
	 * readbacks they declared. Same-frame preparation uses it: capture the
	 * current source, solve on the CPU, then return passes from
	 * `buildRenderFrame`. The host neither presents this submission nor
	 * advances the frame chain.
	 */
	readonly submitPreparePasses?: (
		passes: readonly PanoramaRenderPass[],
		nativeGpuStep?: NativeGpuProgramStep,
	) => Promise<readonly FrameReadback[]>;
	/**
	 * Full per-frame inputs for THIS frame, identical in shape to the object
	 * `buildRenderFrame` receives. A provider that must capture and solve
	 * before it can emit passes uses this instead of re-deriving projection,
	 * calibration, rear PTS, rolling shutter or output size.
	 */
	readonly frame?: PanoramaRenderFrameContext;
}

/** Presented-frame feedback handed to a runtime after a scene frame is shown. */
export interface PanoramaPresentedFrame {
	readonly instanceKey: string;
	/** Surface that presented the frame; same value prepare received. */
	readonly surfaceId?: string;
	/** Host submission index of the frame that was presented. */
	readonly frameIndex: number;
	readonly sourcePtsUs: number;
	readonly requestedStitchMode: string;
	/** False when the host dropped the frame (no presentation happened). */
	readonly presented: boolean;
	/**
	 * True when deferred GPU preparation passes queued for this frame failed to
	 * execute on the compositor, requiring the runtime to discard its session
	 * and rebuild GPU state from scratch on retry.
	 */
	readonly preparationFailed?: boolean;
	/**
	 * Submit passes against the presented frame's source and return their
	 * readbacks. Used for temporal/validation feedback that must observe the
	 * result that was actually shown.
	 */
	readonly submitPasses?: (
		passes: readonly PanoramaRenderPass[],
	) => Promise<readonly FrameReadback[]>;
}

/** Rolling-shutter data supplied by the framework as-is. */
export interface PanoramaRenderRollingShutter {
	readonly corrections: readonly number[];
	readonly axis: 0 | 1;
	readonly direction: number;
	readonly readoutTimeMs: number;
	/** Adaptive-specific frame-center corrections; provider may ignore. */
	readonly frameCenterCorrections?: readonly number[];
}

/**
 * Framework-supplied per-frame inputs. Provider owns everything downstream:
 * calibration packing, projection uniforms and pre-transform passes.
 */
export interface PanoramaRenderFrameContext {
	/** Host presentation lifetime; diagnostic metadata, never a solver input. */
	readonly previewSessionId?: string;
	readonly instanceKey: string;
	/** Surface this frame is composed into; same value prepare received. */
	readonly surfaceId?: string;
	readonly localTime: number;
	readonly elementLocalTime: number;
	readonly sourceTextureId: string;
	readonly sourcePtsUs: number;
	readonly sourceWidth: number;
	readonly sourceHeight: number;
	/**
	 * Output surface this frame is composed into, supplied by the host from
	 * the scene frame request. Output-density work (capture atlases, sampling
	 * grids) must use these; the decoded source size is not the output size.
	 */
	readonly outputWidth: number;
	readonly outputHeight: number;
	readonly auxTextureId?: string;
	readonly auxTextureSource?: unknown;
	readonly auxTextureWidth?: number;
	readonly auxTextureHeight?: number;
	readonly rearPtsUs?: number;
	readonly projection: PanoramaProjectionRequest;
	readonly requestedStitchMode: string;
	readonly calibration: PanoramaCalibration;
	readonly stabilizationQuaternion?: readonly [number, number, number, number];
	readonly rollingShutter?: PanoramaRenderRollingShutter;
	readonly needsStitch: boolean;
	readonly hasSecondaryFrame: boolean;
	readonly debugStitchOnly: boolean;
	readonly colorCorrectionEnabled?: boolean;
	readonly colorCorrectionMethod?: string;
	readonly softAlphaMaskEnabled?: boolean;
	readonly outputTapRequested?: boolean;
}

/** One pre-transform shader pass carrying every field the compositor needs. */
export interface PanoramaRenderPass extends PanoramaProgramPassFields {
	readonly shader: string;
	readonly packedParams: readonly number[];
	readonly packedCalibration: readonly number[];
	readonly auxTextureId?: string;
	readonly auxTextureSource?: unknown;
	readonly auxTextureWidth?: number;
	readonly auxTextureHeight?: number;
	/** Stable tap ID for this pass's output. */
	readonly captureId?: string;
	/** Render this leading pass as a side branch, before presentation passes. */
	readonly captureOnly?: boolean;
}

/** Provider output for a single rendered frame. */
export interface PanoramaRenderFrameResult {
	readonly passes: readonly PanoramaRenderPass[];
}

/** Provider-neutral per-frame runtime data intended for host diagnostics UI. */
export interface PanoramaRuntimeTelemetry {
	readonly previewSessionId?: string;
	readonly providerId: string;
	readonly channel: string;
	readonly instanceKey: string;
	readonly surfaceId: string | null;
	readonly frameIndex: number;
	readonly ptsUs: number;
	readonly values: Readonly<Record<string, string | number | boolean | null>>;
	/** Remove the matching provider/channel/instance/surface sample. */
	readonly clear?: boolean;
}

/**
 * Optional host resources a runtime provider may consume during
 * `initRuntime()`. Framework populates fields it can supply on the
 * running platform. Provider narrows the values it needs.
 */
export interface PanoramaRuntimeInitContext {
	readonly platform: string;
	readonly nativeCompositor: boolean;
	/** Worker-only, same-device access to buffers declared under the `webgpu/` resource prefix. */
	readonly getProgramWebGpuInterop?: () =>
		| {
				readonly device: GPUDevice;
				/** Borrowed until the owning program namespace is reset. */
				buffer(
					namespace: string,
					id: string,
					surfaceId?: string | null,
				): GPUBuffer | undefined;
		  }
		| undefined;
	/** Lazily load the Worker host's WebGPU inference runtime when needed. */
	readonly loadWebGpuInferenceRuntime?: () => Promise<unknown>;
	/** Publish provider-neutral runtime data to host-owned diagnostics UI. */
	readonly reportTelemetry?: (telemetry: PanoramaRuntimeTelemetry) => void;
	/**
	 * Release this provider's named GPU resources (host-owned). `surfaceId`
	 * targets only that host surface's copy of the namespace; without it the
	 * reset is occurrence-wide.
	 */
	readonly resetProgramResources?: (
		namespace?: string,
		surfaceId?: string | null,
	) => Promise<void>;
	readonly invokeNativeBinary?: (
		pluginId: string,
		command: string,
		payload: Uint8Array,
	) => Promise<Uint8Array>;
	/** Run a native GPU extension using buffers declared with `nativeInterop` on this surface. */
	readonly invokeNativeGpuProgram?: (
		pluginId: string,
		operation: string,
		namespace: string,
		buffers: readonly string[],
		surfaceId?: string | null,
	) => Promise<void>;
}
/**
 * `compute.panorama.stitch/v1` — turn dual-lens fisheye frames into a
 * flat/equirectangular/little-planet/etc projection.
 *
 * Providers own their own shader library (`registerShaders`) and their
 * own per-frame packed uniform layout (`buildStitchPasses`). Two
 * providers of this capability MAY coexist in the same session but only
 * one is `active` for any given render; the framework picks via project
 * lock or explicit user selection (docs §5.2).
 *
 * Providers that own per-frame GPU work (Adaptive's control-points
 * temporal mesh) additionally implement `initRuntime()`. The returned
 * `PanoramaStitchRuntime` owns the runtime's whole lifecycle; the
 * framework has no deep import into the provider's internals.
 */
/**
 * Execution realms a provider can serve. The preview routes a scene to the
 * Worker surface only when every provider it needs declares `worker`;
 * a provider without a declaration is treated as main-thread only.
 */
export interface PanoramaRenderPlacement {
	readonly realms: readonly ("worker" | "main")[];
	/** Some inputs need textures owned by the platform compositor. */
	requiresMainPreview?(input: {
		readonly mode: string;
		readonly platform: RimeCutPlatform;
		readonly decodeBackend: CodecBackendPreference | null;
		readonly params: Readonly<Record<string, unknown>>;
	}): boolean;
	/** Optional explanation surfaced by diagnostics. */
	readonly reason?: string;
}

/** Optional provider-owned setting exposed to the host/UI. */
interface PanoramaProviderSettingBase {
	readonly key: string;
	readonly label: string;
	readonly hideOutsideStitchModes?: boolean;
	readonly stitchModes?: readonly string[];
	readonly requiresEnabled?: string;
}

export type PanoramaProviderSetting = PanoramaProviderSettingBase &
	(
		| { readonly type: "boolean"; readonly default: boolean }
		| {
				readonly type: "select";
				readonly default: string;
				readonly options: readonly { value: string; label: string }[];
		  }
	);

export function needsFrameCenterCorrections(mode: string): boolean {
	return (
		mode === "nn-features" || mode === "opflow" || mode === "opflow-fusion"
	);
}

/** Keep the frame inputs identical for the main-thread preview and Worker. */
export function readPanoramaStitchSettings(
	params: Readonly<Record<string, unknown>>,
	mode: string,
): Pick<
	PanoramaRenderFrameContext,
	"colorCorrectionEnabled" | "colorCorrectionMethod" | "softAlphaMaskEnabled"
> {
	const colorPrefix =
		mode === "opflow" || mode === "opflow-fusion"
			? "panorama.opflow.colorCorrection"
			: "panorama.colorCorrection";
	const method = params[`${colorPrefix}.method`];
	return {
		colorCorrectionEnabled: params[`${colorPrefix}.enabled`] === true,
		colorCorrectionMethod: typeof method === "string" ? method : undefined,
		softAlphaMaskEnabled:
			params[`panorama.${mode}.softAlphaMask.enabled`] === true,
	};
}

export interface PanoramaStitchProvider {
	readonly outputCameraContract: typeof PANORAMA_OUTPUT_CAMERA_CONTRACT;
	/** Human-readable provider id (Phase 0 examples: `direct`, `adaptive`). */
	readonly id: string;
	/** UI label (i18n key or literal); framework surfaces this in the mode picker. */
	readonly label: string;
	/** Stitch-mode literals this provider implements, such as `direct`. */
	readonly stitchModes: readonly string[];
	/** Optional provider-owned i18n label keys keyed by stitch mode literal. */
	readonly stitchModeLabels?: Readonly<Record<string, string>>;
	readonly renderPlacement?: PanoramaRenderPlacement;
	readonly settings?: readonly PanoramaProviderSetting[];
	createCalibration(input: PanoramaCalibrationInput): PanoramaCalibration;
	registerShaders(): readonly PanoramaShaderRegistration[];
	buildStitchPasses(
		projection: PanoramaProjectionRequest,
		calibration: PanoramaCalibration,
	): readonly PanoramaStitchPass[];
	buildRenderFrame(ctx: PanoramaRenderFrameContext): PanoramaRenderFrameResult;
	initRuntime?(
		context: PanoramaRuntimeInitContext,
	): Promise<PanoramaStitchRuntime | null>;
	dispose?(): void | Promise<void>;
}

declare module "@rimecut/api" {
	interface CapabilityMap {
		"compute.panorama.stitch/v1": PanoramaStitchProvider;
	}
}
