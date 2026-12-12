import { describe, expect, test } from "bun:test";
import {
	INFERENCE_WORKER_PROTOCOL,
	type InferenceWorkerDescriptor,
} from "@rimecut/inference-contract";
import { InferenceWorkerHost } from "../worker-host";
import { InferenceWorkerRegistry } from "../worker-registry";

class FakeWorker {
	onmessage: ((event: MessageEvent) => void) | null = null;
	onerror: ((event: ErrorEvent) => void) | null = null;
	terminated = false;
	posted: unknown[] = [];

	postMessage(message: unknown): void {
		this.posted.push(message);
	}

	terminate(): void {
		this.terminated = true;
	}

	emit(message: unknown): void {
		this.onmessage?.({ data: message } as MessageEvent);
	}
}

function descriptor(worker: FakeWorker): InferenceWorkerDescriptor {
	return {
		protocol: INFERENCE_WORKER_PROTOCOL,
		providerId: "org.example.yolo",
		capability: "compute.tracking.track/v1",
		modelId: "yolov8n",
		inputContract: "frame.image-bitmap/v1",
		outputContract: "tracking.updates/v1",
		createWorker: () => worker as unknown as Worker,
		createInit: () => ({ modelUrl: "/models/yolov8n.onnx" }),
		supportsCancellation: true,
		maxConcurrentJobs: 1,
	};
}

describe("InferenceWorkerHost", () => {
	test("creates an isolated session from an explicitly selected descriptor", async () => {
		const worker = new FakeWorker();
		const registry = new InferenceWorkerRegistry();
		const value = descriptor(worker);
		registry.register(value);
		const host = new InferenceWorkerHost(registry);
		const session = host.createSession({
			providerId: value.providerId,
			capability: value.capability,
			modelId: value.modelId,
		});
		const init = worker.posted[0] as { sessionId: string };
		worker.emit({
			type: "ready",
			protocol: INFERENCE_WORKER_PROTOCOL,
			sessionId: init.sessionId,
		});
		await session.ready();
		expect(session.state).toBe("ready");
		await host.dispose();
		expect(worker.terminated).toBe(true);
	});

	test("fails closed when no descriptor matches", () => {
		const host = new InferenceWorkerHost(new InferenceWorkerRegistry());
		expect(() =>
			host.createSession({
				providerId: "org.example.missing",
				capability: "compute.tracking.track/v1",
				modelId: "missing",
			}),
		).toThrow(/no inference worker descriptor/i);
	});

	test("does not create sessions after host disposal", async () => {
		const worker = new FakeWorker();
		const registry = new InferenceWorkerRegistry();
		const value = descriptor(worker);
		registry.register(value);
		const host = new InferenceWorkerHost(registry);
		await host.dispose();
		expect(() =>
			host.createSession({
				providerId: value.providerId,
				capability: value.capability,
				modelId: value.modelId,
			}),
		).toThrow(/disposed/i);
	});

	test("allows creating a new session after a prior session was disposed", async () => {
		// Regression: method-level tracking teardown disposes only its own
		// session; the app-lifetime host must keep serving re-initialization.
		const worker = new FakeWorker();
		const registry = new InferenceWorkerRegistry();
		const value = descriptor(worker);
		registry.register(value);
		const host = new InferenceWorkerHost(registry);

		const first = host.createSession({
			providerId: value.providerId,
			capability: value.capability,
			modelId: value.modelId,
		});
		await first.dispose();
		expect(first.state).toBe("disposed");

		const second = host.createSession({
			providerId: value.providerId,
			capability: value.capability,
			modelId: value.modelId,
		});
		const init = worker.posted.at(-1) as { sessionId: string };
		worker.emit({
			type: "ready",
			protocol: INFERENCE_WORKER_PROTOCOL,
			sessionId: init.sessionId,
		});
		await second.ready();
		expect(second.state).toBe("ready");
		expect(second).not.toBe(first);
	});

	test("prunes disposed sessions so the tracked set does not grow unbounded", async () => {
		const worker = new FakeWorker();
		const registry = new InferenceWorkerRegistry();
		const value = descriptor(worker);
		registry.register(value);
		const host = new InferenceWorkerHost(registry);

		for (let i = 0; i < 5; i += 1) {
			const session = host.createSession({
				providerId: value.providerId,
				capability: value.capability,
				modelId: value.modelId,
			});
			await session.dispose();
		}
		const next = host.createSession({
			providerId: value.providerId,
			capability: value.capability,
			modelId: value.modelId,
		});
		const tracked = (host as unknown as { sessions: Set<unknown> }).sessions;
		expect(tracked.size).toBe(1);
		await next.dispose();
		await host.dispose();
		expect(tracked.size).toBe(0);
	});
});
