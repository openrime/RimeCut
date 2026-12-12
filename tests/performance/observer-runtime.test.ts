import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { installPerformanceObserver } from "./observer-runtime";

type Signal = {
	type: string;
	command: string;
	epoch: number;
	startedAtMs?: number;
	stoppedAtMs?: number;
	samples?: Record<string, number[]>;
	overflow?: boolean;
	metrics?: string[];
};

type RuntimeScope = typeof globalThis & {
	Worker?: typeof Worker;
	__rimecutPerformance?: unknown;
	__rimecutPerformanceObserver?: unknown;
};

const runtimeScope = globalThis as RuntimeScope;
const originalWorker = runtimeScope.Worker;

function emptySamples(): Record<string, number[]> {
	return { raf: [], preview: [], decoder: [], compositor: [] };
}

class FakeWorker {
	public readonly messages: Signal[] = [];
	public terminated = false;
	public metrics: string[] = [];
	public drainResponse: (message: Signal) => Signal = (message) => ({
		type: "rimecut-performance",
		command: "drain",
		epoch: message.epoch,
		samples: emptySamples(),
		overflow: false,
		metrics: this.metrics,
	});
	private readonly messageListeners = new Set<
		(event: MessageEvent<unknown>) => void
	>();

	addEventListener(
		type: string,
		listener: (event: MessageEvent<unknown>) => void,
	): void {
		if (type === "message") this.messageListeners.add(listener);
	}

	postMessage(message: Signal): void {
		this.messages.push(message);
		if (message.command === "measureStart") {
			this.emit({
				type: "rimecut-performance",
				command: "measureStartAck",
				epoch: message.epoch,
				metrics: this.metrics,
			});
		}
		if (message.command === "measureStop")
			this.emit(this.drainResponse(message));
	}

	terminate(): void {
		this.terminated = true;
	}

	emit(message: Signal): void {
		for (const listener of this.messageListeners) {
			listener({
				data: message,
				stopImmediatePropagation() {},
			} as MessageEvent<unknown>);
		}
	}
}

function createWorker(name: string): FakeWorker {
	const WorkerConstructor = runtimeScope.Worker;
	if (!WorkerConstructor)
		throw new Error("test Worker constructor is not installed");
	return new WorkerConstructor(name) as unknown as FakeWorker;
}

function markReady(worker: FakeWorker): void {
	worker.emit({
		type: "rimecut-performance",
		command: "ready",
		epoch: 0,
		metrics: worker.metrics,
	});
}

beforeEach(() => {
	Reflect.deleteProperty(runtimeScope, "__rimecutPerformance");
	Reflect.deleteProperty(runtimeScope, "__rimecutPerformanceObserver");
	runtimeScope.Worker = FakeWorker as unknown as typeof Worker;
});

afterEach(() => {
	Reflect.deleteProperty(runtimeScope, "__rimecutPerformance");
	Reflect.deleteProperty(runtimeScope, "__rimecutPerformanceObserver");
	if (originalWorker) runtimeScope.Worker = originalWorker;
	else Reflect.deleteProperty(runtimeScope, "Worker");
});

describe("performance worker runtime", () => {
	test("requires ready workers to acknowledge and preserves native worker identity", async () => {
		const api = installPerformanceObserver();
		const uninstrumented = createWorker("uninstrumented");
		const worker = createWorker("instrumented");
		markReady(worker);

		expect(Object.getPrototypeOf(worker)).toBe(FakeWorker.prototype);
		expect(worker.constructor).toBe(FakeWorker);

		await api.begin();

		expect(uninstrumented.messages).toEqual([]);
		expect(worker.messages.map((message) => message.command)).toEqual([
			"measureStart",
		]);
		await api.stop();
	});

	test("uses acknowledgement capabilities that arrive after worker ready", async () => {
		const api = installPerformanceObserver();
		const worker = createWorker("instrumented");
		markReady(worker);
		worker.metrics = ["decoder"];

		await api.begin();

		expect(api.snapshot().supportedMetrics).toEqual(["decoder"]);
		await api.stop();
	});

	test("excludes terminated workers from a later measurement", async () => {
		const api = installPerformanceObserver();
		const terminated = createWorker("terminated");
		markReady(terminated);
		terminated.terminate();
		const active = createWorker("active");
		markReady(active);

		await api.begin();
		await api.stop();

		expect(terminated.terminated).toBeTrue();
		expect(terminated.messages).toEqual([]);
		expect(active.messages.map((message) => message.command)).toEqual([
			"measureStart",
			"measureStop",
		]);
	});

	test("ignores a stale drain after a stop and restart", async () => {
		const api = installPerformanceObserver();
		const worker = createWorker("fake");
		markReady(worker);

		await api.begin();
		await api.stop();
		await api.begin();
		worker.emit({
			type: "rimecut-performance",
			command: "drain",
			epoch: 1,
			samples: {
				...emptySamples(),
				decoder: [performance.timeOrigin + performance.now()],
			},
			overflow: false,
		});
		await api.stop();

		expect(api.snapshot().rawEvents.decoderFrames).toBe(0);
	});

	test.each([
		["unknown", { ...emptySamples(), unexpected: [] }],
		["incomplete", { raf: [], preview: [], decoder: [] }],
	])("rejects a %s worker drain", async (_kind, samples) => {
		const api = installPerformanceObserver();
		const worker = createWorker("fake");
		worker.drainResponse = (message) => ({
			type: "rimecut-performance",
			command: "drain",
			epoch: message.epoch,
			samples,
			overflow: false,
			metrics: worker.metrics,
		});
		markReady(worker);

		await api.begin();
		await expect(api.stop()).rejects.toThrow("unknown or incomplete drain");
	});

	test.each([
		["samples", { overflow: false }, "without samples"],
		["overflow status", { samples: emptySamples() }, "without overflow status"],
	])("rejects a worker drain without %s", async (_field, drain, message) => {
		const api = installPerformanceObserver();
		const worker = createWorker("fake");
		worker.drainResponse = (request) => ({
			type: "rimecut-performance",
			command: "drain",
			epoch: request.epoch,
			...drain,
			metrics: worker.metrics,
		});
		markReady(worker);

		await api.begin();
		await expect(api.stop()).rejects.toThrow(message);
	});
});
