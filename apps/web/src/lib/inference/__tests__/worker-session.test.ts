import { expect, test } from "bun:test";
import { INFERENCE_WORKER_PROTOCOL } from "@rimecut/inference-contract";
import { InferenceWorkerSession } from "../worker-session";

class FakeWorker {
	onmessage: ((event: MessageEvent) => void) | null = null;
	onerror: ((event: ErrorEvent) => void) | null = null;
	readonly posted: unknown[] = [];
	terminated = false;
	throwOnPost = false;
	postMessage(message: unknown): void {
		if (this.throwOnPost) throw new Error("post failed");
		this.posted.push(message);
	}
	terminate(): void {
		this.terminated = true;
	}
	emit(data: unknown): void {
		this.onmessage?.({ data } as MessageEvent);
	}
	emitError(message = "worker failed"): void {
		this.onerror?.({ message } as ErrorEvent);
	}
}
test("promotes the pending job after the canceled running job completes", async () => {
	const { worker, session } = createFixture();
	ready(worker);
	await session.ready();
	const first = session.submit({ frame: 1 });
	session.submit({ frame: 2 });
	session.cancel(first ?? undefined);
	expect(worker.posted.at(-1)).toMatchObject({
		type: "cancel",
		requestId: first,
	});
	worker.emit({
		type: "result",
		protocol: INFERENCE_WORKER_PROTOCOL,
		sessionId: "session-1",
		requestId: first,
		payload: { frame: 1 },
	});
	expect(worker.posted.at(-1)).toMatchObject({
		type: "job",
		payload: { frame: 2 },
	});
});

function createFixture() {
	const worker = new FakeWorker();
	const session = new InferenceWorkerSession(
		{
			protocol: INFERENCE_WORKER_PROTOCOL,
			providerId: "org.example.detector",
			capability: "compute.example.detect/v1",
			inputContract: "frame/v1",
			outputContract: "detections/v1",
			createWorker: () => worker as unknown as Worker,
			createInit: () => ({ modelUrl: "/model.onnx" }),
			supportsCancellation: true,
			maxConcurrentJobs: 1,
		},
		"session-1",
	);
	return { worker, session };
}

function ready(worker: FakeWorker): void {
	worker.emit({
		type: "ready",
		protocol: INFERENCE_WORKER_PROTOCOL,
		sessionId: "session-1",
	});
}

test("resolves ready and submits an initialized session", async () => {
	const { worker, session } = createFixture();
	expect(session.state).toBe("starting");
	expect(worker.posted).toHaveLength(1);
	ready(worker);
	await session.ready();
	expect(session.state).toBe("ready");
	const requestId = session.submit({ frame: 1 });
	expect(requestId).toBeString();
	expect(worker.posted.at(-1)).toMatchObject({
		type: "job",
		payload: { frame: 1 },
	});
});

test("keeps one running job and replaces the pending job", async () => {
	const { worker, session } = createFixture();
	ready(worker);
	await session.ready();
	const first = session.submit({ frame: 1 });
	const second = session.submit({ frame: 2 });
	const third = session.submit({ frame: 3 });
	expect(first).not.toBeNull();
	expect(second).not.toBeNull();
	expect(third).not.toBeNull();
	expect(
		worker.posted.filter((entry) => (entry as { type: string }).type === "job"),
	).toHaveLength(1);
	worker.emit({
		type: "result",
		protocol: INFERENCE_WORKER_PROTOCOL,
		sessionId: "session-1",
		requestId: first,
		payload: { frame: 1 },
	});
	expect(worker.posted.at(-1)).toMatchObject({
		type: "job",
		payload: { frame: 3 },
	});
});

test("terminates a worker when initialization postMessage throws", () => {
	const worker = new FakeWorker();
	worker.throwOnPost = true;
	expect(
		() =>
			new InferenceWorkerSession(
				{
					protocol: INFERENCE_WORKER_PROTOCOL,
					providerId: "org.example.detector",
					capability: "compute.example.detect/v1",
					inputContract: "frame/v1",
					outputContract: "detections/v1",
					createWorker: () => worker as unknown as Worker,
					createInit: () => ({ modelUrl: "/model.onnx" }),
					supportsCancellation: true,
					maxConcurrentJobs: 1,
				},
				"session-1",
			),
	).toThrow("post failed");
	expect(worker.terminated).toBe(true);
});

test("ignores stale results and fails on worker errors", async () => {
	const { worker, session } = createFixture();
	ready(worker);
	await session.ready();
	const requestId = session.submit({ frame: 1 });
	const received: unknown[] = [];
	session.subscribe((result) => received.push(result));
	worker.emit({
		type: "result",
		protocol: INFERENCE_WORKER_PROTOCOL,
		sessionId: "session-1",
		requestId: "old-request",
		payload: { frame: 0 },
	});
	expect(received).toHaveLength(0);
	worker.emitError();
	expect(session.state).toBe("failed");
	expect(requestId).not.toBeNull();
});

test("disposes idempotently and terminates after a worker crash", async () => {
	const { worker, session } = createFixture();
	worker.emitError();
	await expect(session.ready()).rejects.toThrow("worker failed");
	await session.dispose();
	await session.dispose();
	expect(session.state).toBe("disposed");
	expect(worker.terminated).toBe(true);
});
test("releases transferables when a submission is rejected", async () => {
	const { worker, session } = createFixture();
	ready(worker);
	await session.ready();
	worker.emitError("worker unavailable");
	let closed = false;
	const original = globalThis.ImageBitmap;
	class FakeImageBitmap {
		close(): void {
			closed = true;
		}
	}
	Reflect.set(globalThis, "ImageBitmap", FakeImageBitmap);
	try {
		expect(
			session.submit({ frame: 1 }, [
				new FakeImageBitmap() as unknown as Transferable,
			]),
		).toBeNull();
		expect(closed).toBe(true);
	} finally {
		if (original === undefined)
			Reflect.deleteProperty(globalThis, "ImageBitmap");
		else Reflect.set(globalThis, "ImageBitmap", original);
	}
});

test("retains a running transferred frame until the worker finishes cancellation", async () => {
	const { worker, session } = createFixture();
	ready(worker);
	await session.ready();
	let closed = false;
	const original = globalThis.ImageBitmap;
	class FakeImageBitmap {
		close(): void {
			closed = true;
		}
	}
	Reflect.set(globalThis, "ImageBitmap", FakeImageBitmap);
	try {
		const bitmap = new FakeImageBitmap();
		const first = session.submit({ frame: 1 }, [
			bitmap as unknown as Transferable,
		]);
		session.submit({ frame: 2 });
		session.cancel(first ?? undefined);
		expect(closed).toBe(false);
		expect(worker.posted.at(-1)).toMatchObject({
			type: "cancel",
			requestId: first,
		});

		worker.emit({
			type: "result",
			protocol: INFERENCE_WORKER_PROTOCOL,
			sessionId: "session-1",
			requestId: first,
			payload: { frame: 1 },
		});
		expect(worker.posted.at(-1)).toMatchObject({
			type: "job",
			payload: { frame: 2 },
		});
	} finally {
		if (original === undefined)
			Reflect.deleteProperty(globalThis, "ImageBitmap");
		else Reflect.set(globalThis, "ImageBitmap", original);
	}
});
