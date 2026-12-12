import type {
	CapabilityProvider,
	NnCpuInferenceExecutor,
	NnCpuTensor,
	NnInferenceRuntimeProvider,
	NnInferenceSession,
	RimeCutFeatureModule,
} from "@rimecut/api";
import type { RuntimeProviderFactory } from "@rimecut/api/headless/host";
import * as ort from "onnxruntime-web";

export const WEBONNX_PROVIDER_ID = "org.rimecut.rimeflow-webonnx-base";
export const NN_INFERENCE_CAPABILITY = "runtime.nn.inference/v1";
export const NN_CPU_INFERENCE_CAPABILITY = "runtime.nn.inference/v2";

/** Configure the one onnxruntime-web instance before any WASM session exists. */
export function configureWebOnnxWasm(options: {
	readonly wasmPaths: string | Record<string, string>;
	readonly numThreads?: number;
}): void {
	ort.env.wasm.wasmPaths = options.wasmPaths;
	if (options.numThreads !== undefined)
		ort.env.wasm.numThreads = options.numThreads;
}

type CachedSession = {
	readonly session: ort.InferenceSession;
	tail: Promise<void>;
};

type SessionReservation = {
	readonly pending: Promise<CachedSession>;
	references: number;
};

function disposeTensor(tensor: ort.Tensor): void {
	(tensor as ort.Tensor & { dispose?: () => void }).dispose?.();
}

function tensorDataCopy(tensor: ort.Tensor): NnCpuTensor["data"] {
	if (tensor.data instanceof Float32Array) return new Float32Array(tensor.data);
	if (tensor.data instanceof Int32Array) return new Int32Array(tensor.data);
	if (tensor.data instanceof Int8Array) return new Int8Array(tensor.data);
	if (tensor.data instanceof Uint8Array) return new Uint8Array(tensor.data);
	if (tensor.data instanceof Uint16Array) return new Uint16Array(tensor.data);
	throw new Error(
		`Unsupported CPU tensor type returned by ONNX Runtime: ${tensor.type}`,
	);
}

function tensorToOrt(tensor: NnCpuTensor): ort.Tensor {
	const dims = [...tensor.dims];
	if (tensor.type === "float32" && tensor.data instanceof Float32Array)
		return new ort.Tensor("float32", tensor.data, dims);
	if (tensor.type === "int32" && tensor.data instanceof Int32Array)
		return new ort.Tensor("int32", tensor.data, dims);
	if (tensor.type === "int8" && tensor.data instanceof Int8Array)
		return new ort.Tensor("int8", tensor.data, dims);
	if (tensor.type === "uint8" && tensor.data instanceof Uint8Array)
		return new ort.Tensor("uint8", tensor.data, dims);
	if (tensor.type === "uint16" && tensor.data instanceof Uint16Array)
		return new ort.Tensor("uint16", tensor.data, dims);
	throw new Error(`CPU tensor data does not match dtype ${tensor.type}`);
}

function tensorFromOrt(tensor: ort.Tensor): NnCpuTensor {
	if (!["float32", "int32", "int8", "uint8", "uint16"].includes(tensor.type)) {
		throw new Error(
			`Unsupported named CPU tensor type returned by ONNX Runtime: ${tensor.type}`,
		);
	}
	return {
		data: tensorDataCopy(tensor),
		dims: [...tensor.dims],
		type: tensor.type as NnCpuTensor["type"],
	};
}

function enqueue<T>(cached: CachedSession, task: () => Promise<T>): Promise<T> {
	const result = cached.tail.then(task, task);
	cached.tail = result.then(
		() => undefined,
		() => undefined,
	);
	return result;
}

/**
 * Creates a WASM-only executor. ORT is initialized by the caller's existing
 * app configuration (`/ort/`); this package neither configures another ORT
 * instance nor probes WebGPU.
 */
export function createWebOnnxCpuExecutor(): NnCpuInferenceExecutor {
	const sessions = new Map<string, SessionReservation>();
	const handles = new Map<
		string,
		{
			readonly key: string;
			readonly session: CachedSession;
			readonly reservation: SessionReservation;
		}
	>();
	const bufferKeys = new WeakMap<object, string>();
	let sequence = 0;
	let bufferSequence = 0;
	return {
		runtime: "onnxruntime-web",
		executionProvider: "wasm",
		async createSession(model, options) {
			if (options?.executionProvider && options.executionProvider !== "wasm") {
				throw new Error(
					"WebONNX CPU executor only supports the WASM execution provider",
				);
			}
			let key: string;
			if (typeof model === "string") {
				key = `url:${model}|${options?.modelChecksum ?? ""}`;
			} else if (options?.modelChecksum) {
				key = `buffer:${options.modelChecksum}`;
			} else {
				key = bufferKeys.get(model) ?? `buffer:identity-${++bufferSequence}`;
				bufferKeys.set(model, key);
			}
			let reservation = sessions.get(key);
			if (!reservation) {
				const sessionOptions: ort.InferenceSession.SessionOptions = {
					executionProviders: ["wasm"],
				};
				const created =
					typeof model === "string"
						? ort.InferenceSession.create(model, sessionOptions)
						: ort.InferenceSession.create(
								model instanceof ArrayBuffer ? new Uint8Array(model) : model,
								sessionOptions,
							);
				reservation = {
					pending: created.then((session) => ({
						session,
						tail: Promise.resolve(),
					})),
					references: 0,
				};
				sessions.set(key, reservation);
			}
			// Reserve before awaiting creation: a concurrent release must see this caller.
			reservation.references += 1;
			try {
				const cached = await reservation.pending;
				const id = `webonnx-cpu-${++sequence}`;
				handles.set(id, { key, session: cached, reservation });
				return { id };
			} catch (error) {
				reservation.references -= 1;
				if (sessions.get(key) === reservation) sessions.delete(key);
				throw error;
			}
		},
		async run(handle, feeds, requestedOutputs) {
			const entry = handles.get(handle.id);
			if (!entry)
				throw new Error(`Unknown or released ONNX session: ${handle.id}`);
			return enqueue(entry.session, async () => {
				const inputTensors: ort.Tensor[] = [];
				let outputTensors: Record<string, ort.Tensor> = {};
				try {
					const namedFeeds = Object.fromEntries(
						Object.entries(feeds).map(([name, tensor]) => {
							const ortTensor = tensorToOrt(tensor);
							inputTensors.push(ortTensor);
							return [name, ortTensor];
						}),
					);
					outputTensors = requestedOutputs
						? await entry.session.session.run(namedFeeds, [...requestedOutputs])
						: await entry.session.session.run(namedFeeds);
					return Object.fromEntries(
						Object.entries(outputTensors).map(([name, tensor]) => [
							name,
							tensorFromOrt(tensor),
						]),
					);
				} finally {
					for (const tensor of inputTensors) disposeTensor(tensor);
					for (const tensor of Object.values(outputTensors))
						disposeTensor(tensor);
				}
			});
		},
		async releaseSession(handle: NnInferenceSession) {
			const entry = handles.get(handle.id);
			if (!entry) return;
			handles.delete(handle.id);
			entry.reservation.references -= 1;
			if (entry.reservation.references > 0) return;
			// Retire synchronously, so a new acquire cannot observe a closing session.
			if (sessions.get(entry.key) === entry.reservation)
				sessions.delete(entry.key);
			await enqueue(entry.session, () => entry.session.session.release());
		},
	};
}

export function createWebOnnxRuntimeProviderFactory(): RuntimeProviderFactory<NnInferenceRuntimeProvider> {
	return {
		descriptor: {
			providerId: WEBONNX_PROVIDER_ID,
			capability: NN_INFERENCE_CAPABILITY,
			capabilityVersion: "v1",
			priority: "fallback",
			platforms: ["web"],
			compatibility: { runtime: "webonnx" },
		},
		async acquire() {
			return {
				descriptor: this.descriptor,
				implementation: {
					runtime: "onnxruntime-web",
					platform: "web",
					transport: "webgpu",
				},
				async activate() {},
				async drain() {},
				async deactivate() {},
				async dispose() {},
			};
		},
	};
}

/** Headless host factory for the WASM-only named CPU tensor capability. */
export function createWebOnnxCpuRuntimeProviderFactory(): RuntimeProviderFactory<NnCpuInferenceExecutor> {
	return {
		descriptor: {
			providerId: WEBONNX_PROVIDER_ID,
			capability: NN_CPU_INFERENCE_CAPABILITY,
			capabilityVersion: "v2",
			priority: "fallback",
			platforms: ["web"],
			compatibility: {
				runtime: "webonnx",
				transport: "wasm",
				namedTensors: true,
			},
		},
		async acquire() {
			return {
				descriptor: this.descriptor,
				implementation: createWebOnnxCpuExecutor(),
				async activate() {},
				async drain() {},
				async deactivate() {},
				async dispose() {},
			};
		},
	};
}

export const webOnnxRuntimeProvider: CapabilityProvider<"runtime.nn.inference/v1"> =
	{
		providerId: WEBONNX_PROVIDER_ID,
		capability: NN_INFERENCE_CAPABILITY,
		implementation: {
			runtime: "onnxruntime-web",
			platform: "web",
			transport: "webgpu",
		},
		compatibility: {
			runtime: "webonnx",
			inputContract: "nchw-f32",
			gpuBuffer: "webgpu",
		},
		source: "manifest",
	};

export const webOnnxCpuRuntimeProvider: CapabilityProvider<"runtime.nn.inference/v2"> =
	{
		providerId: WEBONNX_PROVIDER_ID,
		capability: NN_CPU_INFERENCE_CAPABILITY,
		implementation: createWebOnnxCpuExecutor(),
		compatibility: {
			runtime: "webonnx",
			transport: "wasm",
			namedTensors: true,
		},
		source: "manifest",
	};

export const webOnnxProviderModule: RimeCutFeatureModule = {
	id: WEBONNX_PROVIDER_ID,
	name: "Rimeflow Web ONNX Runtime Provider",
	getHandlers: () => [],
	getProviders: () => [webOnnxRuntimeProvider, webOnnxCpuRuntimeProvider],
};

export default webOnnxProviderModule;
