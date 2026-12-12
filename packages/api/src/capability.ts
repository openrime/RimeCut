import type { CodecBackendExtension } from "./codec-backend";
import type { ReadbackProvider } from "./headless/readback";
import type {
	CompositorService,
	MediaPipelineService,
	StabilizerService,
	TexturePipelineService,
} from "./pipelines";

/**
 * Capability contract for the RimeCut plugin system.
 *
 * Introduced in @rimecut/api@0.3.1 as the foundation for Phase 0.2 of
 * the refactor plan (docs/rimecut-refactor.md §5.1, §14.1.2).
 *
 * A capability identifies a versioned, vendor-neutral interface that plugins
 * either consume (`requiresCapabilities`) or provide (`provides`). Multiple
 * providers may declare the same capability; the host picks one via explicit
 * user/project/profile selection (§5.2), not by install order or ID clash.
 */

/**
 * Recognized capability scopes. See docs/rimecut-refactor.md §5.1.
 *
 * - `feature`  — user-visible Feature Module (e.g. `feature.panorama.projection/v1`)
 * - `compute`  — replaceable algorithm (e.g. `compute.panorama.stitch/v1`)
 * - `media`    — media parsing/probing/conversion (e.g. `media.telemetry.parse/v1`)
 * - `render`   — frame/texture/shader/compositor pipeline stage
 * - `runtime`  — codec / GPU / ML runtime (e.g. `runtime.media.codec/v1`)
 * - `host`     — capability the host exposes to plugins (e.g. `host.gpu.metal-device/v1`)
 */
export const CAPABILITY_SCOPES = [
	"feature",
	"compute",
	"media",
	"render",
	"runtime",
	"host",
] as const;

export type CapabilityScope = (typeof CAPABILITY_SCOPES)[number];

/**
 * Extensible map of capability id → provider implementation type.
 *
 * The base map is empty. Framework and provider packages augment it via TS
 * declaration merging so that `CapabilityProvider<K>` gives the correct
 * `implementation` type without any `downcast`:
 *
 * ```ts
 * declare module "@rimecut/api" {
 *   interface CapabilityMap {
 *     "compute.panorama.stitch/v1": PanoramaStitchProvider;
 *   }
 * }
 * ```
 *
 * Capability ids that are NOT in the augmented map are still accepted as
 * strings — the loader validates the grammar at runtime — but consumers lose
 * static typing and must treat `implementation` as `unknown`.
 */
export interface NnInferenceRuntimeProvider {
	readonly runtime: "onnxruntime-web" | "onnx-runtime" | "litert-v2" | "coreml";
	readonly platform: "web" | "native" | "android" | "apple";
	readonly transport?: "webgpu";
	readonly minimumApi?: number;
}

/** A CPU tensor addressed by an ONNX graph input or output name. */
export interface NnCpuTensor {
	readonly data:
		| Float32Array
		| Int32Array
		| Int8Array
		| Uint8Array
		| Uint16Array;
	readonly dims: readonly number[];
	readonly type: "float32" | "int32" | "int8" | "uint8" | "uint16";
}

export interface NnInferenceSessionOptions {
	/** WASM is the required execution provider for static CPU inference. */
	readonly executionProvider?: "wasm";
	/** Stable asset checksum; enables safe session reuse across callers. */
	readonly modelChecksum?: string;
}

/** Opaque handle; consumers must release it through its executor. */
export interface NnInferenceSession {
	readonly id: string;
}

/**
 * Model-agnostic named CPU tensor executor. A provider keeps independent
 * sessions alive by model identity, so two-stage models never replace each
 * other's inference session.
 */
export interface NnCpuInferenceExecutor {
	readonly runtime: "onnxruntime-web" | "onnx-runtime";
	readonly executionProvider: "wasm";
	createSession(
		model: string | ArrayBuffer | Uint8Array,
		options?: NnInferenceSessionOptions,
	): Promise<NnInferenceSession>;
	run(
		session: NnInferenceSession,
		feeds: Readonly<Record<string, NnCpuTensor>>,
		requestedOutputs?: readonly string[],
	): Promise<Readonly<Record<string, NnCpuTensor>>>;
	releaseSession(session: NnInferenceSession): Promise<void>;
}

export interface CapabilityMap {
	/**
	 * Native/platform-specific codec + GPU runtime seam. Providers register
	 * a `CodecBackendExtension` that owns decode/encode session lifecycle and
	 * hardware GPU interop (VideoToolbox+Metal on Apple, Media Foundation+
	 * D3D12 on Windows, MediaCodec+Vulkan on Android). WebCodecs is the
	 * cross-platform fallback shipped by `@rimecut/provider-web-codec`.
	 * (docs/rimecut-refactor.md §5.1, §7.4, §14.2.3.)
	 */
	"runtime.media.codec/v1": CodecBackendExtension;
	/**
	 * GPU device pairing for the codec seam. The selected provider
	 * declares which `GpuContext` binding the session's codec handles
	 * are valid against (`gpuBinding` compatibility tag); the host owns
	 * the concrete device (#16 decision 1.1).
	 */
	"runtime.gpu.device/v1": null;
	/**
	 * Pixel readback seam for consumers that need CPU-side pixel
	 * bytes (thumbnail sampler, panorama preview, waveform, regression
	 * fixtures). Returns a `SharedFrameBuffer` descriptor pointing at
	 * host-owned shared memory; pixel bytes NEVER cross the IPC
	 * boundary (docs/rimecut-refactor.md §14.3.5).
	 */
	"runtime.frame.readback/v1": ReadbackProvider;
	/** Host texture pipeline service contributed by a manifest provider. */
	"render.texture.pipeline/v1": TexturePipelineService;
	/** Host media pipeline service contributed by a manifest provider. */
	"media.runtime.pipeline/v1": MediaPipelineService;
	/** Host compositor service contributed by a manifest provider. */
	"render.frame.compositor/v1": CompositorService;
	/** Feature-owned stabilization service used by preview and export. */
	"feature.video.stabilization/v1": StabilizerService;
	/** Replaceable neural-network runtime shared by rimeflow operators. */
	"runtime.nn.inference/v1": NnInferenceRuntimeProvider;
	/** CPU named-tensor executor for multi-session ONNX models. */
	"runtime.nn.inference/v2": NnCpuInferenceExecutor;
}

/**
 * Union of statically known capability ids. Falls back to `string` when the
 * map has not been augmented, so untyped code keeps compiling.
 */
export type CapabilityId = keyof CapabilityMap extends never
	? string
	: keyof CapabilityMap & string;

/**
 * Implementation type for a capability id. `unknown` when the id is not
 * present in `CapabilityMap` (e.g. third-party capability that has not
 * augmented the map).
 */
export type CapabilityImplementation<K extends string> =
	K extends keyof CapabilityMap ? CapabilityMap[K] : unknown;

/**
 * Manifest-side declaration that a plugin package provides a capability.
 * Consumed by the plugin loader during registration.
 */
export interface CapabilityDeclaration {
	/** Capability id, e.g. `compute.panorama.stitch/v1`. */
	readonly capability: string;
	/**
	 * Optional priority hint used only when multiple providers of the same
	 * capability are installed AND the user/project has not made an explicit
	 * selection. `primary` prefers the provider to be surfaced first; `fallback`
	 * marks it as the safety net. Actual selection still follows §5.2.
	 */
	readonly priority?: "primary" | "fallback";
	/**
	 * Optional pointer (package-relative path) to a JSON Schema describing the
	 * provider's configuration payload persisted in a project file.
	 */
	readonly configSchema?: string;
}

/**
 * Runtime capability provider entry returned by
 * `RimeCutFeatureModule.getProviders()`.
 */
export interface CapabilityProvider<K extends string = CapabilityId> {
	/** Stable method IDs defined by this provider. Delegated methods retain their original owner. */
	readonly ownedMethodIds?: readonly string[];
	/** Globally-unique reverse-DNS provider id (e.g. `org.rimecut.panorama-direct`). */
	readonly providerId: string;
	/** Capability id this entry implements. */
	readonly capability: K;
	/** Implementation object typed via {@link CapabilityMap} declaration merging. */
	readonly implementation: CapabilityImplementation<K>;
	/**
	 * Opaque compatibility tags used by the loader's ProviderSet resolver
	 * (docs §5.1 Provider 组合约束) to reject incompatible combinations, e.g.
	 * `{ codecHandle: "webcodecs-videoframe" }` vs `{ codecHandle: "vt-cvimagebuffer" }`.
	 */
	readonly compatibility?: Readonly<Record<string, unknown>>;
	/** Manifest-declared provider source. */
	readonly source: "manifest";
	/** Optional cleanup hook invoked when the session releases the provider. */
	dispose?(): void | Promise<void>;
}

/** Full parse of a capability id. */
export interface CapabilityIdParseResult {
	readonly scope: CapabilityScope;
	readonly segments: readonly string[];
	readonly major: number;
}

// Segments: lowercase ASCII + digits + internal hyphens; no leading/trailing hyphen.
const SEGMENT = "[a-z0-9]+(?:-[a-z0-9]+)*";
// Full id: <scope>.<segment>.<segment>[.<segment>]…/vN — at least 3 segments before /vN.
const CAPABILITY_ID_PATTERN = new RegExp(
	`^(${SEGMENT})(?:\\.(${SEGMENT})){2,}\\/v[1-9][0-9]*$`,
);

/**
 * Parse a capability id. Returns `null` when the value violates the grammar
 * described in docs/rimecut-refactor.md §5.1.
 */
export function parseCapabilityId(
	value: string,
): CapabilityIdParseResult | null {
	if (typeof value !== "string" || !CAPABILITY_ID_PATTERN.test(value)) {
		return null;
	}
	const slash = value.lastIndexOf("/");
	const body = value.slice(0, slash);
	const version = value.slice(slash + 1);
	const segments = body.split(".");
	const scope = segments[0];
	if (!(CAPABILITY_SCOPES as readonly string[]).includes(scope)) return null;
	const major = Number(version.slice(1));
	if (!Number.isInteger(major) || major < 1) return null;
	return { scope: scope as CapabilityScope, segments, major };
}

/** True when {@link parseCapabilityId} would accept `value`. */
export function isValidCapabilityId(value: string): boolean {
	return parseCapabilityId(value) !== null;
}

/**
 * Append a human-readable error to `errors` when `value` is not a valid
 * capability id under the grammar. Used by the manifest validator.
 */
export function validateCapabilityId(
	value: unknown,
	field: string,
	errors: string[],
): void {
	if (typeof value !== "string") {
		errors.push(`${field} must be a string capability id`);
		return;
	}
	if (!parseCapabilityId(value)) {
		errors.push(
			`${field} is not a valid capability id (expected <scope>.<domain>.<name>[.<sub>]/vN with scope in ${CAPABILITY_SCOPES.join(
				"|",
			)}): ${value}`,
		);
	}
}

/**
 * Read-only view of the runtime capability registry exposed to plugins as
 * `services.capabilities`. Consumers ask by capability id; the host resolves
 * the active provider based on project + profile lock (docs
 * /rimecut-refactor.md §5.2). Undefined when no provider is registered.
 *
 * `list()` returns every capability id that has at least one registered
 * provider — useful for feature-detection UI and diagnostic dumps.
 * `getAll()` returns every implementation for one capability in registry
 * order; use it only when a capability supports algorithm-level dispatch.
 */
export interface CapabilityLookup {
	get<K extends string>(capability: K): CapabilityImplementation<K> | undefined;
	getAll<K extends string>(
		capability: K,
	): readonly CapabilityImplementation<K>[];
	list(): readonly string[];
}
