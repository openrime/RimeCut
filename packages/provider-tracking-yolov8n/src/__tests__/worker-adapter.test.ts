import { afterEach, describe, expect, test } from "bun:test";
import type {
	InferenceWorkerDiagnostic,
	InferenceWorkerDescriptor,
} from "@rimecut/inference-contract";
import type { TrackingFrameInput } from "@rimecut/tracking-contract";
import {
	createYoloWorkerDetectorProvider,
	createYoloWorkerTrackerProvider,
	type YoloWorkerInit,
	type YoloWorkerSession,
	type YoloWorkerSessionFactory,
} from "../worker/worker-adapter";

type SessionErrorListener = (diagnostic: InferenceWorkerDiagnostic) => void;

class FakeSession<TPayload, TResult>
	implements YoloWorkerSession<TPayload, TResult>
{
	readonly submissions: Array<{
		requestId: string;
		payload: TPayload;
		transfer: readonly Transferable[];
	}> = [];
	private readonly listeners = new Set<
		(result: { readonly requestId: string; readonly payload: TResult }) => void
	>();
	private readonly errorListeners = new Set<SessionErrorListener>();

	readyError: Error | null = null;

	ready(): Promise<void> {
		return this.readyError
			? Promise.reject(this.readyError)
			: Promise.resolve();
	}

	submit(payload: TPayload, transfer: readonly Transferable[] = []): string {
		const requestId = `request-${this.submissions.length + 1}`;
		this.submissions.push({ requestId, payload, transfer });
		return requestId;
	}

	subscribe(
		listener: (result: {
			readonly requestId: string;
			readonly payload: TResult;
		}) => void,
	): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	subscribeErrors(listener: SessionErrorListener): () => void {
		this.errorListeners.add(listener);
		return () => this.errorListeners.delete(listener);
	}

	cancel(): void {}
	async dispose(): Promise<void> {
		this.disposed = true;
	}

	disposed = false;

	emit(requestId: string, payload: TResult): void {
		for (const listener of this.listeners) listener({ requestId, payload });
	}

	emitError(diagnostic: InferenceWorkerDiagnostic): void {
		for (const listener of this.errorListeners) listener(diagnostic);
	}
}

const assets = {
	wasmAssetUrl: "https://assets.example/tracking.wasm",
	modelAssetUrl: "https://assets.example/yolov8n.onnx",
	ortWasmPaths: "https://assets.example/ort/",
};
async function waitForSubmission<TPayload, TResult>(
	session: FakeSession<TPayload, TResult>,
	index: number,
): Promise<(typeof session.submissions)[number]> {
	for (let attempt = 0; attempt < 20; attempt += 1) {
		const submission = session.submissions[index];
		if (submission) return submission;
		await Promise.resolve();
	}
	throw new Error(`Worker submission ${index} was not created`);
}
const originalCreateImageBitmap = Object.getOwnPropertyDescriptor(
	globalThis,
	"createImageBitmap",
);
const originalVideoFrame = Object.getOwnPropertyDescriptor(
	globalThis,
	"VideoFrame",
);

afterEach(() => {
	if (originalCreateImageBitmap) {
		Reflect.defineProperty(
			globalThis,
			"createImageBitmap",
			originalCreateImageBitmap,
		);
	} else {
		Reflect.deleteProperty(globalThis, "createImageBitmap");
	}
	if (originalVideoFrame) {
		Reflect.defineProperty(globalThis, "VideoFrame", originalVideoFrame);
	} else {
		Reflect.deleteProperty(globalThis, "VideoFrame");
	}
});

describe("YOLO worker detector adapter", () => {
	test("disposes the Worker session when tracker initialization fails", async () => {
		const session = new FakeSession<unknown, unknown>();
		session.readyError = new Error("runtime initialization failed");
		const sessionFactory: YoloWorkerSessionFactory = <TPayload, TResult>() =>
			session as unknown as YoloWorkerSession<TPayload, TResult>;
		const tracker = createYoloWorkerTrackerProvider({ assets, sessionFactory });

		await expect(
			tracker.init({
				algorithm: "yolov8n-track",
				canvasWidth: 640,
				canvasHeight: 360,
			}),
		).rejects.toThrow("runtime initialization failed");
		await Promise.resolve();

		expect(session.disposed).toBe(true);
	});
	test("creates a host-owned session with explicit asset URLs and correlates its response by request id", async () => {
		let descriptor: InferenceWorkerDescriptor<YoloWorkerInit> | null = null;
		const session = new FakeSession<unknown, unknown>();
		const sessionFactory: YoloWorkerSessionFactory = <TPayload, TResult>(
			next,
		) => {
			descriptor = next;
			return session as unknown as YoloWorkerSession<TPayload, TResult>;
		};
		const detector = createYoloWorkerDetectorProvider({
			assets,
			sessionFactory,
		});
		await detector.init({
			model: "yolov8n",
			assetService: { read: async () => new ArrayBuffer(0) },
		});

		expect(descriptor?.createInit()).toEqual({
			canvasWidth: 1,
			canvasHeight: 1,
			model: "yolov8n",
			...assets,
		});

		const bitmap = {} as ImageBitmap;
		const previousCreateImageBitmap = globalThis.createImageBitmap;
		Object.defineProperty(globalThis, "createImageBitmap", {
			configurable: true,
			value: async () => bitmap,
		});
		try {
			const request: TrackingFrameInput = {
				source: {} as CanvasImageSource,
				frame: 17,
				time: 2.5,
				generation: 1,
				coordinateSpace: "preview",
				canvasWidth: 640,
				canvasHeight: 360,
			};
			const pending = detector.detect(request);
			await Promise.resolve();
			const submission = await waitForSubmission(session, 0);
			expect(submission.transfer).toEqual([bitmap]);
			session.emit("foreign-request", { frame: 0, time: 0, detections: [] });
			await Promise.resolve();
			session.emit(submission.requestId, {
				frame: 17,
				time: 2.5,
				detections: [],
			});
			expect(await pending).toEqual({ frame: 17, time: 2.5, detections: [] });
		} finally {
			Object.defineProperty(globalThis, "createImageBitmap", {
				configurable: true,
				value: previousCreateImageBitmap,
			});
		}
	});

	test("transfers a decoded VideoFrame without snapshotting it on the host", async () => {
		const session = new FakeSession<unknown, unknown>();
		const sessionFactory: YoloWorkerSessionFactory = <TPayload, TResult>() =>
			session as unknown as YoloWorkerSession<TPayload, TResult>;
		const detector = createYoloWorkerDetectorProvider({
			assets,
			sessionFactory,
		});
		await detector.init({
			model: "yolov8n",
			assetService: { read: async () => new ArrayBuffer(0) },
		});

		class FakeVideoFrame {}
		const source = new FakeVideoFrame() as unknown as VideoFrame;
		const previousVideoFrame = globalThis.VideoFrame;
		const previousCreateImageBitmap = globalThis.createImageBitmap;
		Object.defineProperty(globalThis, "VideoFrame", {
			configurable: true,
			value: FakeVideoFrame,
		});
		Object.defineProperty(globalThis, "createImageBitmap", {
			configurable: true,
			value: () => {
				throw new Error("host snapshot must not run");
			},
		});
		try {
			const pending = detector.detect({
				source,
				frame: 17,
				time: 2.5,
				generation: 1,
				coordinateSpace: "preview",
				canvasWidth: 640,
				canvasHeight: 360,
			});
			const submission = await waitForSubmission(session, 0);
			expect(submission.payload).toEqual({
				op: "detect",
				frame: {
					kind: "video-frame",
					frame: 17,
					time: 2.5,
					width: 640,
					height: 360,
					source,
				},
			});
			expect(submission.transfer).toEqual([source]);
			session.emit(submission.requestId, {
				frame: 17,
				time: 2.5,
				detections: [],
			});
			await pending;
		} finally {
			Object.defineProperty(globalThis, "VideoFrame", {
				configurable: true,
				value: previousVideoFrame,
			});
			Object.defineProperty(globalThis, "createImageBitmap", {
				configurable: true,
				value: previousCreateImageBitmap,
			});
		}
	});

	test("rejects pending inference when the Worker reports an error", async () => {
		const session = new FakeSession<unknown, unknown>();
		const sessionFactory: YoloWorkerSessionFactory = <TPayload, TResult>() =>
			session as unknown as YoloWorkerSession<TPayload, TResult>;
		const detector = createYoloWorkerDetectorProvider({
			assets,
			sessionFactory,
		});
		await detector.init({
			model: "yolov8n",
			assetService: { read: async () => new ArrayBuffer(0) },
		});

		const previousCreateImageBitmap = globalThis.createImageBitmap;
		Object.defineProperty(globalThis, "createImageBitmap", {
			configurable: true,
			value: async () => ({}) as ImageBitmap,
		});
		try {
			const pending = detector.detect({
				source: {} as CanvasImageSource,
				frame: 1,
				time: 0,
				generation: 1,
				coordinateSpace: "preview",
				canvasWidth: 640,
				canvasHeight: 360,
			});
			await waitForSubmission(session, 0);
			session.emitError({
				code: "job-failed",
				stage: "job",
				message: "ORT inference failed",
				recoverable: false,
			});
			await expect(pending).rejects.toThrow("ORT inference failed");
		} finally {
			Object.defineProperty(globalThis, "createImageBitmap", {
				configurable: true,
				value: previousCreateImageBitmap,
			});
		}
	});

	test("serializes seed, frame, result, remove, and disposal through its Worker session", async () => {
		const session = new FakeSession<unknown, unknown>();
		const sessionFactory: YoloWorkerSessionFactory = <TPayload, TResult>() =>
			session as unknown as YoloWorkerSession<TPayload, TResult>;
		const tracker = createYoloWorkerTrackerProvider({ assets, sessionFactory });
		await tracker.init({
			algorithm: "yolov8n-track",
			canvasWidth: 640,
			canvasHeight: 360,
		});

		const seeded = tracker.addTarget({
			targetId: "subject",
			point: { x: 0.25, y: 0.5 },
		});
		const seed = session.submissions[0];
		expect(seed.payload).toEqual({
			op: "seed",
			seed: { targetId: "subject", point: { x: 0.25, y: 0.5 } },
		});
		session.emit(seed.requestId, []);
		await seeded;

		const bitmap = {} as ImageBitmap;
		const previousCreateImageBitmap = globalThis.createImageBitmap;
		Object.defineProperty(globalThis, "createImageBitmap", {
			configurable: true,
			value: async () => bitmap,
		});
		try {
			const stepped = tracker.step({
				source: {} as CanvasImageSource,
				frame: 18,
				time: 3,
				canvasWidth: 640,
				canvasHeight: 360,
			});
			await Promise.resolve();
			const step = await waitForSubmission(session, 1);
			expect(step.transfer).toEqual([bitmap]);
			session.emit("foreign-request", []);
			const updates = [
				{
					targetId: "subject",
					frame: 18,
					time: 3,
					confidence: 0.9,
					lost: false,
				},
			];
			session.emit(step.requestId, updates);
			expect(await stepped).toEqual(updates);

			tracker.removeTarget("subject");
			await Promise.resolve();
			const remove = session.submissions[2];
			expect(remove.payload).toEqual({ op: "remove", targetId: "subject" });
			session.emit(remove.requestId, []);
		} finally {
			Object.defineProperty(globalThis, "createImageBitmap", {
				configurable: true,
				value: previousCreateImageBitmap,
			});
		}

		tracker.dispose();
		await Promise.resolve();
		expect(session.disposed).toBe(true);
	});
	test("keeps only the newest pending tracking frame", async () => {
		const session = new FakeSession<unknown, unknown>();
		const sessionFactory: YoloWorkerSessionFactory = <TPayload, TResult>() =>
			session as unknown as YoloWorkerSession<TPayload, TResult>;
		const tracker = createYoloWorkerTrackerProvider({ assets, sessionFactory });
		await tracker.init({
			algorithm: "yolov8n-track",
			canvasWidth: 640,
			canvasHeight: 360,
		});
		const seed = tracker.addTarget({
			targetId: "subject",
			point: { x: 0.25, y: 0.5 },
		});
		const seedSubmission = await waitForSubmission(session, 0);
		session.emit(seedSubmission.requestId, []);
		await seed;

		const bitmaps = [
			{ close() {} },
			{ close() {} },
			{ close() {} },
		] as ImageBitmap[];
		const previousCreateImageBitmap = globalThis.createImageBitmap;
		let bitmapIndex = 0;
		Object.defineProperty(globalThis, "createImageBitmap", {
			configurable: true,
			value: async () => bitmaps[bitmapIndex++],
		});
		try {
			const step1 = tracker.step({
				source: {} as CanvasImageSource,
				frame: 1,
				time: 1,
				canvasWidth: 640,
				canvasHeight: 360,
			});
			const first = await waitForSubmission(session, 1);
			const step2 = tracker.step({
				source: {} as CanvasImageSource,
				frame: 2,
				time: 2,
				canvasWidth: 640,
				canvasHeight: 360,
			});
			const step3 = tracker.step({
				source: {} as CanvasImageSource,
				frame: 3,
				time: 3,
				canvasWidth: 640,
				canvasHeight: 360,
			});
			session.emit(first.requestId, []);
			const newest = await waitForSubmission(session, 2);
			expect(
				(newest.payload as { op: "step"; frame: { frame: number } }).frame
					.frame,
			).toBe(3);
			session.emit(newest.requestId, []);
			await expect(step1).resolves.toEqual([]);
			await expect(step2).resolves.toEqual([]);
			await expect(step3).resolves.toEqual([]);
		} finally {
			Object.defineProperty(globalThis, "createImageBitmap", {
				configurable: true,
				value: previousCreateImageBitmap,
			});
		}
		tracker.dispose();
	});
});
