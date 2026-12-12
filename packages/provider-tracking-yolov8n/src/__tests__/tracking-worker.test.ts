import { describe, expect, test } from "bun:test";
import type {
	InferenceFrame,
	InferenceWorkerResponse,
} from "@rimecut/inference-contract";
import { INFERENCE_WORKER_PROTOCOL } from "@rimecut/inference-contract";
import type { TrackerUpdate } from "@rimecut/tracking-contract";
import { installYoloTrackingWorker } from "../worker/tracking-worker";

type Posted = InferenceWorkerResponse<TrackerUpdate[]>;

class FakeScope {
	readonly posted: Posted[] = [];
	readonly listeners: Array<(event: { data: unknown }) => void> = [];

	addEventListener(
		_type: string,
		listener: (event: { data: unknown }) => void,
	): void {
		this.listeners.push(listener);
	}

	postMessage(message: InferenceWorkerResponse<TrackerUpdate[]>): void {
		this.posted.push(message);
	}

	dispatch(request: unknown): void {
		for (const listener of this.listeners) listener({ data: request });
	}
}

const frame = (n: number): InferenceFrame => ({
	kind: "rgba8",
	frame: n,
	time: n / 15,
	width: 1,
	height: 1,
	pixels: new ArrayBuffer(4),
});

function request(type: "init", descriptor: unknown): unknown;
function request(type: "dispose"): unknown;
function request(type: "job", payload: unknown, requestId: string): unknown;
function request(type: string, payload?: unknown, requestId?: string): unknown {
	return {
		type,
		protocol: INFERENCE_WORKER_PROTOCOL,
		sessionId: "s1",
		...(type === "job" ? { payload, requestId } : {}),
		...(type === "init" ? { descriptor: payload } : {}),
	};
}

const initDescriptor = {
	providerId: "org.rimecut.tracking-yolov8n",
	capability: "compute.tracking.track/v1",
	modelId: "yolov8n",
	inputContract: "rimecut/tracking-frame/v1",
	outputContract: "rimecut/tracking-updates/v1",
	createWorker: undefined,
	createInit: undefined,
	init: {
		canvasWidth: 1,
		canvasHeight: 1,
		modelAssetUrl: "http://localhost/models/yolov8n.onnx",
		wasmAssetUrl: "http://localhost/wasm/rimeflow_tracking_bg.wasm",
		ortWasmPaths: "/ort/",
	},
};

// bun lacks OffscreenCanvas; the rgba8 frame path needs a minimal double.
if (typeof globalThis.OffscreenCanvas === "undefined") {
	Object.defineProperty(globalThis, "OffscreenCanvas", {
		configurable: true,
		writable: true,
		value: class {
			width: number;
			height: number;
			constructor(width: number, height: number) {
				this.width = width;
				this.height = height;
			}
			getContext() {
				return {
					drawImage() {},
					putImageData() {},
				};
			}
		},
	});
}
if (typeof globalThis.ImageData === "undefined") {
	(globalThis as Record<string, unknown>).ImageData = class {};
}

describe("YOLO tracking worker message serialization", () => {
	test("resolves root-relative model and WASM assets from a blob Worker URL", async () => {
		const scope = new FakeScope();
		scope.location = {
			href: "blob:http://localhost:3000/worker-id",
			origin: "http://localhost:3000",
		};
		let wasmInitUrl = "";
		let modelInitUrl = "";
		const wasmModule = {
			default: async (input?: { module_or_path?: string }) => {
				wasmInitUrl = input?.module_or_path ?? "";
			},
			YoloTrackerWasm: class {
				init_with_options = async (modelUrl: string) => {
					modelInitUrl = modelUrl;
				};
				detect_and_track_frame = async () => new Float32Array(0);
				detect_only_frame = async () => new Float32Array(0);
				release() {}
				free() {}
			},
		};

		installYoloTrackingWorker(scope as unknown as WorkerScope, wasmModule);
		scope.dispatch(
			request("init", {
				...initDescriptor,
				init: {
					...initDescriptor.init,
					modelAssetUrl: "/models/yolov8n.onnx",
					wasmAssetUrl: "/_next/static/media/tracking.wasm",
				},
			}),
		);
		for (let i = 0; i < 10; i += 1) await Promise.resolve();

		expect(wasmInitUrl).toBe(
			"http://localhost:3000/_next/static/media/tracking.wasm",
		);
		expect(modelInitUrl).toBe("http://localhost:3000/models/yolov8n.onnx");
	});
	test("passes transferred ImageBitmap directly to the runtime", async () => {
		const scope = new FakeScope();
		const bitmap = { width: 1024, height: 256, close() {} };
		let receivedFrame: unknown;
		const wasmModule = {
			default: async () => {},
			YoloTrackerWasm: class {
				init_with_options = async () => {};
				detect_and_track_frame = async (frame: unknown) => {
					receivedFrame = frame;
					return new Float32Array(0);
				};
				detect_only_frame = async () => new Float32Array(0);
				release() {}
				free() {}
			},
		};

		installYoloTrackingWorker(scope as unknown as WorkerScope, wasmModule);
		scope.dispatch(request("init", initDescriptor));
		for (let i = 0; i < 10; i += 1) await Promise.resolve();
		scope.dispatch(
			request(
				"job",
				{
					op: "step",
					frame: {
						kind: "image-bitmap",
						frame: 1,
						time: 1 / 15,
						width: 1024,
						height: 256,
						source: bitmap,
					},
				},
				"r1",
			),
		);
		for (let i = 0; i < 10; i += 1) await Promise.resolve();

		expect(receivedFrame).toBe(bitmap);
	});
	test("dispose waits for an in-flight step job and does not re-enter the runtime", async () => {
		const scope = new FakeScope();
		const releaseOrder: string[] = [];
		let pendingStep: ((value: Float32Array) => void) | null = null;
		const runtime = {
			init_with_options: async () => {},
			detect_and_track_frame: (_canvas: unknown) =>
				new Promise<Float32Array>((resolve) => {
					pendingStep = resolve;
				}),
			detect_only_frame: async () => new Float32Array(0),
			release: () => releaseOrder.push("release"),
			free: () => releaseOrder.push("free"),
		};
		const wasmModule = {
			default: async () => {},
			YoloTrackerWasm: class {
				init_with_options = runtime.init_with_options;
				detect_and_track_frame = runtime.detect_and_track_frame;
				detect_only_frame = runtime.detect_only_frame;
				release = runtime.release;
				free = runtime.free;
			},
		};

		{
			installYoloTrackingWorker(scope as unknown as WorkerScope, wasmModule);
			scope.dispatch(request("init", initDescriptor));
			for (let i = 0; i < 10; i += 1) await Promise.resolve();
			expect(scope.posted.some((m) => m.type === "ready")).toBe(true);

			scope.dispatch(
				request(
					"job",
					{ op: "seed", seed: { targetId: "t1", point: { x: 0.5, y: 0.5 } } },
					"r0",
				),
			);
			await Promise.resolve();

			// A step job whose inference is suspended until the test resolves it.
			scope.dispatch(request("job", { op: "step", frame: frame(1) }, "r1"));
			await Promise.resolve();
			await Promise.resolve();

			// Dispose arrives while the step job is suspended awaiting inference.
			scope.dispatch(request("dispose"));
			await Promise.resolve();
			await Promise.resolve();

			// The runtime borrow must not be re-entered while the step is pending.
			expect(releaseOrder).toEqual([]);
			expect(scope.posted.some((m) => m.type === "disposed")).toBe(false);

			// Settling the step job lets the queued dispose run afterwards.
			pendingStep?.(new Float32Array([0.4, 0.4, 0.6, 0.6, 0.9, 0]));
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();

			expect(releaseOrder).toEqual(["release", "free"]);
			expect(scope.posted.some((m) => m.type === "disposed")).toBe(true);
			const stepResult = scope.posted.find(
				(m) => m.type === "result" && m.requestId === "r1",
			);
			expect(stepResult).toBeDefined();
		}
	});
});

describe("YOLO tracking worker pending-binding grace", () => {
	test("unbound target is not reported lost before a track is bound nearby", async () => {
		const scope = new FakeScope();
		const empty = new Float32Array(0);
		const wasmModule = {
			default: async () => {},
			YoloTrackerWasm: class {
				init_with_options = async () => {};
				detect_and_track_frame = async () => empty;
				detect_only_frame = async () => empty;
				release() {}
				free() {}
			},
		};
		installYoloTrackingWorker(scope as unknown as WorkerScope, wasmModule);
		scope.dispatch(request("init", initDescriptor));
		for (let i = 0; i < 10; i += 1) await Promise.resolve();

		scope.dispatch(
			request(
				"job",
				{ op: "seed", seed: { targetId: "t1", point: { x: 0.5, y: 0.5 } } },
				"r0",
			),
		);
		await Promise.resolve();

		scope.dispatch(request("job", { op: "step", frame: frame(1) }, "r1"));
		for (let i = 0; i < 10; i += 1) await Promise.resolve();
		const stepResult = scope.posted.find(
			(m) => m.type === "result" && m.requestId === "r1",
		);
		expect(stepResult).toBeDefined();
		const payload = stepResult?.type === "result" ? stepResult.payload : null;
		expect(payload).toEqual([]);
	});
});
