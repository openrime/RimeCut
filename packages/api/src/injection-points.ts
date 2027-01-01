import type { FrameReadback } from "./readback";
import type {
	AssetThumbnailSampler,
	AudioSourceContext,
	AudioSourceReplacement,
	MediaInspectorTab,
	PluginAgentSkill,
	PluginParamDefinition,
	PluginPropertyTab,
	PropertyTabContext,
} from "./types";
import type {
	DecodedFrame,
	DecodeStrategy,
	MediaFormatRegistration,
	MediaProbeContext,
	MediaSource,
	PrepareTextureRegistration,
	NativeGpuProgramStep,
	ProgramPassSubmission,
} from "./pipelines";
import type { MovementPreset } from "./movement";
import type { ReactNode } from "react";

/** Half-open absolute source ticks. Gaps are pending. */
export interface ClipStatusRange {
	readonly start: number;
	readonly end: number;
	readonly state: "running" | "ready" | "unsupported" | "failed";
}

/** Each active job contributes one read-only strip, keyed by a stable feature id. */
export interface ClipStatusSource {
	/** Read-only preflight. Do not start a job or change the active clip. */
	inspect?(signal: AbortSignal): Promise<readonly ClipStatusRange[]>;
	readonly id: string;
	subscribe(onChange: () => void): () => void;
	/** Return the same array until the state changes. */
	getSnapshot(): readonly ClipStatusRange[];
}

export type InjectionPointId =
	| "media.typeDetect"
	| "media.probe"
	| "media.decodeOpen"
	| "media.insertClip"
	| "media.formatRegister"
	| "media.sourceAdmission"
	| "media.telemetryExtract"
	| "media.normalizeAsset"
	| "render.shaderRegister"
	| "render.frame"
	| "render.prepareFrame"
	| "render.framePresented"
	| "render.surfaceDispose"
	| "clip.params"
	| "clip.bounds"
	| "ui.propertyTabs"
	| "ui.assetBadges"
	| "ui.mediaTabExtensions"
	| "ui.mediaInspectorTabs"
	| "ui.statusBar"
	| "audio.source"
	| "audio.dispose"
	| "ai.skills"
	| "timeline.clipStatusRanges"
	| "timeline.thumbnailSampler"
	| "timeline.thumbnailDispose"
	| "ui.movementPresets";

export interface TypeDetectContext {
	readonly fileName: string;
	readonly source: MediaSource;
}

export interface DecodeOpenContext {
	readonly mediaId: string;
	readonly source: MediaSource;
	readonly metadata: Readonly<Record<string, unknown>>;
	readonly videoTrackCount?: number;
}

export interface InsertClipContext {
	readonly mediaId: string;
	readonly metadata: Readonly<Record<string, unknown>>;
	readonly elementType: string;
}

export interface SourceReader {
	getSize(): Promise<number>;
	read(start: number, end: number): Promise<Uint8Array>;
	/** Reads up to 256 exact ranges (≤16 MiB total) in request order into one buffer, without gaps. */
	readRanges?(
		ranges: readonly { start: number; end: number }[],
	): Promise<Uint8Array>;
	/** Fully validate/extract through this host's parser and retain the prepared result. */
	prepareTelemetry?(requiredBrand?: string): Promise<void>;
}

export interface SourceAdmissionContext {
	readonly source: MediaSource;
	readonly reader: SourceReader;
	readonly fileName?: string;
}

/**
 * Result of a provider-executed media repair operation.
 */
export interface MediaRepairResult {
	readonly source: MediaSource;
	readonly diagnostics?: string;
}

/**
 * In-memory provider repair descriptor on a rejection notice.
 * Enables automatic conversion/repair into an admitted MediaSource.
 */
export interface MediaRejectionRepair {
	/**
	 * Localization key for the action button, looked up in the rejection's
	 * `i18nNamespace` (or dialog fallback).
	 */
	readonly labelKey: string;
	/**
	 * Executes the repair operation, returning an updated MediaSource or
	 * a repair result with diagnostics.
	 */
	readonly run: () => Promise<MediaSource | MediaRepairResult>;
}

export interface MediaRejectionNotice {
	readonly id?: string;
	readonly fileName?: string;
	readonly sourcePath?: string;
	readonly isWebFile?: boolean;
	readonly status: "transfer-required" | "invalid" | string;
	readonly detectedVersion?: string;
	readonly supportedVersion?: string;
	readonly cause?: string;
	readonly command?: string;
	readonly commandExplanation?: string;
	readonly commandExplanationKey?: string;
	readonly i18nNamespace?: string;
	readonly title?: string;
	readonly description?: string;
	readonly docsHelpButton?: string;
	readonly conversionHelp?: string;
	readonly details?: Readonly<Record<string, unknown>>;
	readonly repair?: MediaRejectionRepair;
}

export interface SourceAdmissionResult {
	readonly claimed: boolean;
	readonly admitted: boolean;
	readonly rejection?: MediaRejectionNotice;
	readonly detectedVersion?: string;
	readonly supportedVersion?: string;
}

export interface TelemetryExtractContext {
	/** Host-owned extraction gated by a four-byte printable container brand. */
	readonly extractWithHost?: (requiredBrand: string) => Promise<unknown>;
	readonly source: MediaSource;
	readonly path?: string;
	readonly mediaId?: string;
}

export interface TelemetryExtractResult {
	readonly claimed: boolean;
	readonly telemetry?: unknown;
	readonly error?: string;
}

export interface NormalizeAssetContext {
	readonly asset: Record<string, unknown>;
}

export type ShaderStage = "fragment" | "compute";

/**
 * One declared binding, addressed by the numbers authored in the WGSL.
 *
 * `uniform` is the host `EffectUniforms` block (`resolution`, `time`, `_pad`,
 * `params: array<vec4f, 10>`), `calibration` is the read-only f32 storage fed
 * from the pass `packedCalibration`, `texture`/`storage` values come from the
 * pass, and `sampler` is the host's linear sampler.
 */
export type ShaderBindingDecl =
	| {
			readonly group: number;
			readonly binding: number;
			readonly kind: "uniform";
	  }
	| {
			readonly group: number;
			readonly binding: number;
			readonly kind: "texture";
			readonly filterable?: boolean;
	  }
	| {
			readonly group: number;
			readonly binding: number;
			readonly kind: "sampler";
	  }
	| {
			readonly group: number;
			readonly binding: number;
			readonly kind: "calibration";
	  }
	| {
			readonly group: number;
			readonly binding: number;
			readonly kind: "storage";
			readonly readOnly?: boolean;
			readonly minSize?: number;
	  };

export interface ShaderRegistration {
	readonly id: string;
	readonly wgslSource: string;
	/** Register at first use by a standalone program submission. */
	readonly onProgramPass?: true;
	/** Pipeline kind; defaults to `fragment`. */
	readonly stage?: ShaderStage;
	/** Entry point; defaults to `fragment_main` / `main`. */
	readonly entryPoint?: string;
	/** Declared bindings. Required for `compute`; optional for legacy fragment shaders. */
	readonly bindings?: readonly ShaderBindingDecl[];
	/** The shader consumes the secondary (rear-lens) texture at group 2. */
	readonly withAux?: boolean;
	/** The shader requires the per-pass storage binding at group(1), binding(1). */
	readonly requiresStorage?: boolean;
}

/**
 * Shared asynchronous preparation stage.
 *
 * Runs before any provider resolves this frame's passes. It is the only place
 * readbacks become available, so `buildRenderFrame` stays synchronous and
 * data-only.
 */
export interface RenderPrepareContext {
	/** Transient provider inspection for this preview occurrence only. */
	readonly panoramaInspection?: string;
	/** Optional second capture slot on a continuous preview surface. */
	readonly previewCapture?: {
		readonly captureId?: number;
		scheduleNativePair?(
			run: (capture: {
				readonly id: number;
				readonly signal: AbortSignal;
				readonly front: Extract<DecodedFrame, { kind: "native-texture" }>;
				readonly rear: Extract<DecodedFrame, { kind: "native-texture" }>;
				readonly rearTextureId: string;
				readonly submit: NonNullable<
					RenderPrepareContext["submitPreparePasses"]
				>;
			}) => Promise<void>,
			orderedPlayback?: boolean,
		): void;
		/** Synchronously borrows decoder samples. The host clones them for asynchronous capture. */
		schedule(
			source: DecodedFrame,
			aux: PrepareTextureRegistration,
			run: (capture: {
				readonly id: number;
				readonly signal: AbortSignal;
				readonly submit: NonNullable<
					RenderPrepareContext["submitPreparePasses"]
				>;
			}) => Promise<void>,
		): void;
	};
	/** Presentation lifecycle identity; diagnostics only. */
	readonly previewSessionId?: string;
	/** Borrowed decoded sample used to create sourceTextureId, when available. */
	readonly sourceVideoFrame?: VideoFrame;
	/** Immutable sample selected for this preparation, including its paired rear.
	 * Providers must use this pair across async preparation and pass resolution;
	 * re-reading a mutable decoder cache can return a different output ordinal.
	 */
	readonly sourceFrame?: DecodedFrame | null;
	/**
	 * Authored occurrence identity for metadata/prepare bookkeeping. Two
	 * surfaces preparing the same occurrence share this value.
	 */
	readonly instanceKey: string;
	/**
	 * Decoder-session key the host used for THIS frame's source texture. Front
	 * (host-materialized) pixels and rear/aux requests must come from one
	 * decoder session. Providers consume `sourceFrame.pairedRear` from this
	 * preparation instead of resolving the rear from a mutable cache by time.
	 * The key embeds the surface owner (see `sourceInstanceKey`),
	 * so a capture surface never shares the mutable native texture of the live
	 * preview.
	 */
	readonly sourceInstanceKey: string;
	/**
	 * Compositor surface (preview, project cover, export, nested capture) this
	 * frame belongs to. Stable for the surface's lifetime and distinct between
	 * surfaces; two surfaces preparing the same occurrence share `instanceKey`
	 * but never this value. Providers that keep per-surface state — sessions,
	 * named GPU resources, readback routing — must scope it by `surfaceId`, or
	 * a concurrent capture surface will replace the live preview's state.
	 */
	readonly surfaceId?: string;
	readonly mediaAsset: Record<string, unknown>;
	/** Authored element params, resolved the same way `render.frame` receives them. */
	readonly params: Record<string, unknown>;
	readonly panoramaRenderTypeOverride?: "direct";
	/** Media sample time (seconds), matching the decoded source frame. */
	readonly localTime: number;
	/** Element-local timeline time used for parameter resolution. */
	readonly elementLocalTime: number;
	readonly sourcePtsUs: number;
	readonly sourceTextureId: string;
	readonly sourceWidth: number;
	readonly sourceHeight: number;
	/**
	 * Output surface this frame is composed into (the scene frame request's
	 * width/height). Output-density work the provider prepares — capture
	 * atlases, sampling grids — must use these, never the decoded source size.
	 */
	readonly outputWidth: number;
	readonly outputHeight: number;
	/** Host-submission index for this scene frame, monotonic per process. */
	readonly frameIndex: number;
	/**
	 * True when this frame preparation explicitly targets the native host GPU
	 * compositor (e.g. offline native export while preview stays on WebCodecs).
	 */
	readonly nativeGpu?: boolean;
	/**
	 * Run provider-declared passes for THIS frame in their own submission and
	 * return the readbacks they declared. Providers use it when a CPU solve
	 * must see the current source frame before the render passes are resolved
	 * (same-frame preparation). The host never presents this submission and
	 * never advances the frame chain.
	 */
	readonly submitPreparePasses?: (
		passes: ProgramPassSubmission["passes"],
		nativeGpuStep?: NativeGpuProgramStep,
	) => Promise<readonly FrameReadback[]>;
	/**
	 * Host-internal: register a texture the provider already resolved for THIS
	 * frame (normally the rear/aux sample). The host uploads it before the
	 * prepare submission, so `frame-aux`/`auxTextureId` bind this frame's
	 * pixels instead of the previous frame's. Not forwarded to
	 * `PanoramaStitchPrepareContext`.
	 */
	readonly registerPrepareTexture?: (
		texture: PrepareTextureRegistration,
	) => void;
	/** Animated parameter resolution, same semantics as `render.frame`. */
	readonly animations?: Record<string, unknown>;
	readonly resolveParam?: (
		propertyPath: string,
		localTime: number,
		fallback: number,
	) => number;
	readonly resolveDiscreteParam?: (
		propertyPath: string,
		localTime: number,
		fallback: string | boolean | number,
	) => string | boolean | number;
}

/**
 * Delivered once the compositor has presented this scene frame. Providers that
 * feed the presented result back into their own state (temporal validation,
 * color feedback) declare their passes through `submitPasses`; Direct
 * registers no handler.
 */
export interface RenderFramePresentedContext {
	readonly instanceKey: string;
	/**
	 * The surface that presented this frame; same value the matching
	 * `render.prepareFrame` received. Feedback state must be keyed by it so a
	 * cover/export surface cannot feed its result into the preview's session.
	 */
	readonly surfaceId?: string;
	/** Surface-scoped source texture id the presented frame sampled. */
	readonly sourceTextureId?: string;
	readonly mediaAsset: Record<string, unknown>;
	readonly params: Record<string, unknown>;
	/** Host submission index of the frame that was just presented. */
	readonly frameIndex: number;
	/** False when the frame was dropped (export ownership, pending decode). */
	readonly presented: boolean;
	/**
	 * True when deferred GPU preparation passes queued for this frame failed to
	 * execute on the compositor (for example, `frame-preparation-failed`), so
	 * stateful providers that assumed those passes ran must discard their
	 * session and rebuild from fresh GPU state on retry.
	 */
	readonly preparationFailed?: boolean;
	readonly sourcePtsUs: number;
	readonly submitPasses?: (
		passes: ProgramPassSubmission["passes"],
	) => Promise<readonly FrameReadback[]>;
}

/**
 * A host surface is being torn down. Providers drop every CPU/GPU session
 * keyed by this surface and must not wait for work the dead host surface can
 * no longer settle. Sibling surfaces keep their state.
 */
export interface SurfaceDisposeContext {
	/** Host surface scope the matching prepare/presented contexts carried. */
	readonly surfaceId: string;
}

export interface RenderFrameContext {
	/** Presentation lifecycle identity; diagnostics only. */
	readonly previewSessionId?: string;
	readonly params: Record<string, unknown>;
	readonly mediaAsset: Record<string, unknown>;
	/** Compositor surface this frame belongs to; see `RenderPrepareContext`. */
	readonly surfaceId?: string;
	/**
	 * Decoder-session key of this frame's source texture; same value the
	 * matching `render.prepareFrame` received. Rear/aux requests must use it so
	 * the rear sample comes from the front sample's decoder session.
	 */
	readonly sourceInstanceKey?: string;
	/** Presentation consumers of this occurrence, resolved by the active host surface. */
	readonly panoramaSphereRequested?: boolean;
	readonly panoramaOutputTapRequested?: boolean;
	readonly panoramaRenderTypeOverride?: "direct";
	/**
	 * Output surface this frame is composed into (the scene frame request's
	 * width/height). Resolvers that emit output-density passes must size them
	 * from these fields, not from the decoded source dimensions.
	 */
	readonly outputWidth: number;
	readonly outputHeight: number;
	readonly animations?: Record<string, unknown>;
	readonly resolveParam: (
		propertyPath: string,
		localTime: number,
		fallback: number,
	) => number;
	readonly resolveDiscreteParam: (
		propertyPath: string,
		localTime: number,
		fallback: string | boolean | number,
	) => string | boolean | number;
}

export interface ClipParamsContext {
	readonly elementType: string;
}

export interface ClipBoundsContext {
	readonly elementType: string;
	readonly mediaAsset?: Record<string, unknown>;
	readonly canvasSize: { readonly width: number; readonly height: number };
}

export interface InjectionPointMap {
	"media.typeDetect": {
		ctx: TypeDetectContext;
		result: { readonly mediaType: "video" | "image" | "audio" } | undefined;
	};
	"media.probe": { ctx: MediaProbeContext; result: Record<string, unknown> };
	"media.decodeOpen": {
		ctx: DecodeOpenContext;
		result: DecodeStrategy | undefined;
	};
	"media.insertClip": {
		ctx: InsertClipContext;
		result: Record<string, unknown>;
	};
	"media.formatRegister": { ctx: undefined; result: MediaFormatRegistration };
	"media.sourceAdmission": {
		ctx: SourceAdmissionContext;
		result: SourceAdmissionResult | undefined;
	};
	"media.telemetryExtract": {
		ctx: TelemetryExtractContext;
		result: TelemetryExtractResult | undefined;
	};
	"media.normalizeAsset": {
		ctx: NormalizeAssetContext;
		result: Record<string, unknown> | undefined;
	};
	"render.shaderRegister": {
		ctx: undefined;
		result: readonly ShaderRegistration[];
	};
	"render.frame": { ctx: RenderFrameContext; result: Record<string, unknown> };
	"render.framePresented": {
		ctx: RenderFramePresentedContext;
		// biome-ignore lint/suspicious/noConfusingVoidType: fire-and-forget point; `void` is the "nothing collected" result, and making it `undefined` would reject `() => void` handlers at the dispatcher.
		result: void;
	};
	// biome-ignore lint/suspicious/noConfusingVoidType: fire-and-forget point; `void` is the "nothing collected" result, and making it `undefined` would reject `() => void` handlers at the dispatcher.
	"render.prepareFrame": { ctx: RenderPrepareContext; result: void };
	// biome-ignore lint/suspicious/noConfusingVoidType: fire-and-forget teardown point; see above.
	"render.surfaceDispose": { ctx: SurfaceDisposeContext; result: void };
	"clip.params": {
		ctx: ClipParamsContext;
		result: readonly PluginParamDefinition[];
	};
	"clip.bounds": {
		ctx: ClipBoundsContext;
		result: { readonly width: number; readonly height: number } | undefined;
	};
	"ui.propertyTabs": {
		ctx: PropertyTabContext;
		result: readonly PluginPropertyTab[];
	};
	"audio.source": {
		ctx: AudioSourceContext;
		result: AudioSourceReplacement | undefined;
	};
	"ui.assetBadges": { ctx: Record<string, unknown>; result: ReactNode | null };
	"ui.mediaTabExtensions": {
		ctx: PropertyTabContext;
		result: ReactNode | null;
	};
	"ui.mediaInspectorTabs": {
		ctx: PropertyTabContext;
		result: readonly MediaInspectorTab[];
	};
	"ui.statusBar": { ctx: undefined; result: ReactNode | null };
	"audio.dispose": { ctx: undefined; result: undefined };
	"ai.skills": { ctx: undefined; result: readonly PluginAgentSkill[] };
	"timeline.clipStatusRanges": {
		ctx: PropertyTabContext & { readonly selected: boolean };
		result: ClipStatusSource | undefined;
	};
	"timeline.thumbnailSampler": {
		ctx: { readonly asset: Record<string, unknown> };
		result: AssetThumbnailSampler | undefined;
	};
	"timeline.thumbnailDispose": { ctx: undefined; result: undefined };
	"ui.movementPresets": {
		ctx: undefined;
		result: readonly MovementPreset[];
	};
}

export interface InjectionHandler<
	P extends InjectionPointId = InjectionPointId,
> {
	readonly featureId: string;
	readonly point: P;
	readonly priority?: number;
	handle(
		ctx: InjectionPointMap[P]["ctx"],
	): InjectionPointMap[P]["result"] | Promise<InjectionPointMap[P]["result"]>;
}

export type AnyInjectionHandler = {
	[P in InjectionPointId]: InjectionHandler<P>;
}[InjectionPointId];
