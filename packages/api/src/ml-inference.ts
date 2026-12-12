/**
 * `runtime.ml.inference/v1` — session-level ML runtime capability
 * (docs/rimecut-refactor.md §5.1, §5.2, §6, §14.1.5). Framework
 * registers exactly one active adapter per session (Web ONNX Runtime
 * inside browsers/Tauri web; native ORT execution provider inside
 * the Tauri desktop app); provider packages resolve the current
 * adapter through `services.capabilities.get("runtime.ml.inference/v1")`
 * and load their own models through it. Keeps the tracker + video
 * inpainting providers from bundling their own ORT copy per package.
 *
 * Phase 0 keeps the surface narrow: session load + close, tensor
 * feed, tensor readback. Rich features (op registration, IO
 * bindings, session reuse) come with 0.4+ once tracker + inpainting
 * providers actually consume the seam.
 */

/**
 * Tensor payload passed to `session.run(inputs)` and returned by it.
 * Provider packages own the tensor-shape math; the runtime treats
 * `data` opaquely so it can trampoline through any transport
 * (postMessage clone, IPC bincode, native FFI).
 */
export interface MlTensor {
	readonly data:
		| Float32Array
		| Float64Array
		| Int8Array
		| Int16Array
		| Int32Array
		| Uint8Array
		| Uint16Array
		| Uint32Array
		| BigInt64Array
		| BigUint64Array
		| readonly string[]
		| readonly boolean[];
	readonly dims: readonly number[];
	readonly type:
		| "float32"
		| "float64"
		| "int8"
		| "int16"
		| "int32"
		| "int64"
		| "uint8"
		| "uint16"
		| "uint32"
		| "uint64"
		| "bool"
		| "string";
}

/** Options accepted when creating a session; provider-specific keys allowed. */
export interface MlSessionCreateOptions {
	/** Execution provider hints in priority order (e.g. `["webgpu", "wasm"]`). */
	readonly executionProviders?: readonly string[];
	/** Free-form provider config passed through verbatim. */
	readonly extra?: Readonly<Record<string, unknown>>;
}

/**
 * A live inference session. Emitted by
 * `MlInferenceProvider.createSession`. Run keys are provider-defined
 * but MUST match the loaded model's input/output graph.
 */
export interface MlSession {
	run(
		inputs: Readonly<Record<string, MlTensor>>,
	): Promise<Readonly<Record<string, MlTensor>>>;
	dispose(): void | Promise<void>;
}

/**
 * `runtime.ml.inference/v1` — provider-facing entry point for the
 * session's ML runtime. Framework registers exactly one implementation
 * per session; every `provider-tracking-*` /
 * `provider-video-inpainting-*` package resolves this capability at
 * init time and loads its own weights through it.
 *
 * Loading MAY come from either a raw model buffer (typical for
 * plugin-bundled weights: `services.assets.read(...)` → pass buffer
 * here) or a URL string (typical for host-managed model caches /
 * remote fetch).
 */
export interface MlInferenceProvider {
	/** Semver-ish backend id (`"onnxruntime-web@1.27"`, `"native-ort@1.19"`). */
	readonly backendId: string;
	/** Backends this provider announces (e.g. `["wasm", "webgpu"]`). */
	readonly availableExecutionProviders: readonly string[];
	createSession(
		model: ArrayBufferLike | Uint8Array | string,
		options?: MlSessionCreateOptions,
	): Promise<MlSession>;
}

declare module "./capability" {
	interface CapabilityMap {
		"runtime.ml.inference/v1": MlInferenceProvider;
	}
}
