import { createPerformanceObserver, performanceMetrics } from "./observer";
import type {
	PerformanceMetric,
	PerformanceObserver,
	PerformanceSnapshot,
} from "./observer";

const performanceMessageType = "rimecut-performance";
const maximumWorkerSamplesPerMetric = 4_096;

const registeredPerformanceMetrics = new Set<PerformanceMetric>();

type PerformanceCommand =
	| "measureStart"
	| "measureStartAck"
	| "measureStop"
	| "ready"
	| "drain";

type WorkerSamples = Record<PerformanceMetric, number[]>;

type PerformanceSignal = {
	type: typeof performanceMessageType;
	command: PerformanceCommand;
	epoch: number;
	startedAtMs?: number;
	stoppedAtMs?: number;
	samples?: WorkerSamples;
	overflow?: boolean;
	metrics?: PerformanceMetric[];
};

type PerformanceApi = {
	begin(options?: { reset?: boolean; durationMs?: number }): Promise<void>;
	stop(): Promise<void>;
	snapshot(): PerformanceSnapshot;
};

type PerformanceGlobal = typeof globalThis & {
	__rimecutPerformance?: PerformanceApi;
	__rimecutPerformanceObserver?: PerformanceObserver;
};

type WorkerRegistration = {
	postMessage(message: PerformanceSignal): void;
	terminate(): void;
};

type RegisteredWorker = {
	worker: WorkerRegistration;
	ready: boolean;
	metrics: Set<PerformanceMetric>;
};

type PendingConfirmation = {
	command: "measureStartAck" | "drain";
	epoch: number;
	pending: Set<string>;
	resolve(): void;
	reject(error: Error): void;
	cancelTimeout(): void;
};

function createWorkerSamples(): WorkerSamples {
	return { raf: [], preview: [], decoder: [], compositor: [] };
}

function epochNow(): number {
	return performance.timeOrigin + performance.now();
}

function isPerformanceMetric(value: unknown): value is PerformanceMetric {
	return (
		typeof value === "string" &&
		(performanceMetrics as readonly string[]).includes(value)
	);
}

function performanceMetricCapabilities(): PerformanceMetric[] {
	return performanceMetrics.filter((metric) =>
		registeredPerformanceMetrics.has(metric),
	);
}

export function registerPerformanceMetric(metric: PerformanceMetric): void {
	registeredPerformanceMetrics.add(metric);
	const scope = globalThis as PerformanceGlobal;
	scope.__rimecutPerformanceObserver?.registerSupportedMetric(metric);
}

function workerMetricsFromSignal(
	workerId: string,
	signal: PerformanceSignal,
): PerformanceMetric[] {
	if (!Array.isArray(signal.metrics)) {
		throw new Error(
			`performance worker ${workerId} sent a message without metric capabilities`,
		);
	}
	if (
		signal.metrics.some((metric) => !isPerformanceMetric(metric)) ||
		new Set(signal.metrics).size !== signal.metrics.length
	) {
		throw new Error(
			`performance worker ${workerId} sent invalid metric capabilities`,
		);
	}
	return signal.metrics;
}

function workerSamplesFromDrain(
	workerId: string,
	signal: PerformanceSignal,
): WorkerSamples {
	if (signal.overflow !== false) {
		throw new Error(
			signal.overflow
				? `performance worker ${workerId} exceeded the bounded sample buffer`
				: `performance worker ${workerId} sent a drain without overflow status`,
		);
	}
	if (
		!signal.samples ||
		typeof signal.samples !== "object" ||
		Array.isArray(signal.samples)
	) {
		throw new Error(
			`performance worker ${workerId} sent a drain without samples`,
		);
	}
	const sampleKeys = Object.keys(signal.samples);
	if (
		sampleKeys.length !== performanceMetrics.length ||
		sampleKeys.some((metric) => !isPerformanceMetric(metric))
	) {
		throw new Error(
			`performance worker ${workerId} sent an unknown or incomplete drain`,
		);
	}
	for (const metric of performanceMetrics) {
		const samples = signal.samples[metric];
		if (!Array.isArray(samples) || samples.some((at) => !Number.isFinite(at))) {
			throw new Error(
				`performance worker ${workerId} sent invalid ${metric} drain samples`,
			);
		}
	}
	return signal.samples;
}

function isPerformanceSignal(value: unknown): value is PerformanceSignal {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Partial<PerformanceSignal>;
	return (
		candidate.type === performanceMessageType &&
		typeof candidate.command === "string" &&
		typeof candidate.epoch === "number"
	);
}

function installWorkerBridge(): void {
	if (typeof window !== "undefined" || typeof self === "undefined") return;
	const workerScope = self as unknown as {
		addEventListener(
			type: "message",
			listener: (event: MessageEvent<unknown>) => void,
		): void;
		postMessage(message: PerformanceSignal): void;
		__rimecutPerformanceWorkerEpoch?: number;
		__rimecutPerformanceWorkerStartAtMs?: number;
		__rimecutPerformanceWorkerSamples?: WorkerSamples;
		__rimecutPerformanceWorkerOverflow?: boolean;
	};
	workerScope.addEventListener("message", (event) => {
		if (!isPerformanceSignal(event.data)) return;
		event.stopImmediatePropagation();
		if (event.data.command === "measureStart") {
			workerScope.__rimecutPerformanceWorkerEpoch = event.data.epoch;
			workerScope.__rimecutPerformanceWorkerStartAtMs = event.data.startedAtMs;
			workerScope.__rimecutPerformanceWorkerSamples = createWorkerSamples();
			workerScope.__rimecutPerformanceWorkerOverflow = false;
			workerScope.postMessage({
				type: performanceMessageType,
				command: "measureStartAck",
				epoch: event.data.epoch,
				metrics: performanceMetricCapabilities(),
			});
			return;
		}
		if (event.data.command !== "measureStop") return;
		if (workerScope.__rimecutPerformanceWorkerEpoch !== event.data.epoch)
			return;
		workerScope.postMessage({
			type: performanceMessageType,
			command: "drain",
			epoch: event.data.epoch,
			samples:
				workerScope.__rimecutPerformanceWorkerSamples ?? createWorkerSamples(),
			overflow: workerScope.__rimecutPerformanceWorkerOverflow ?? false,
			metrics: performanceMetricCapabilities(),
		});
		workerScope.__rimecutPerformanceWorkerEpoch = undefined;
		workerScope.__rimecutPerformanceWorkerStartAtMs = undefined;
		workerScope.__rimecutPerformanceWorkerSamples = undefined;
		workerScope.__rimecutPerformanceWorkerOverflow = false;
	});
	workerScope.postMessage({
		type: performanceMessageType,
		command: "ready",
		epoch: 0,
		metrics: performanceMetricCapabilities(),
	});
}

installWorkerBridge();

export function recordPerformanceTick(metric: PerformanceMetric): void {
	const scope = globalThis as PerformanceGlobal;
	if (scope.__rimecutPerformanceObserver) {
		scope.__rimecutPerformanceObserver.record(metric);
		return;
	}
	if (typeof window !== "undefined" || typeof self === "undefined") return;
	const workerScope = self as unknown as {
		__rimecutPerformanceWorkerEpoch?: number;
		__rimecutPerformanceWorkerStartAtMs?: number;
		__rimecutPerformanceWorkerSamples?: WorkerSamples;
		__rimecutPerformanceWorkerOverflow?: boolean;
	};
	if (workerScope.__rimecutPerformanceWorkerEpoch === undefined) return;
	const at = epochNow();
	if (at < (workerScope.__rimecutPerformanceWorkerStartAtMs ?? at)) return;
	const samples = workerScope.__rimecutPerformanceWorkerSamples;
	if (!samples || workerScope.__rimecutPerformanceWorkerOverflow) return;
	const metricSamples = samples[metric];
	if (metricSamples.length >= maximumWorkerSamplesPerMetric) {
		workerScope.__rimecutPerformanceWorkerOverflow = true;
		return;
	}
	metricSamples.push(at);
}

export function installPerformanceObserver(): PerformanceApi {
	const scope = globalThis as PerformanceGlobal;
	if (scope.__rimecutPerformance) return scope.__rimecutPerformance;
	const observer = createPerformanceObserver();
	for (const metric of registeredPerformanceMetrics)
		observer.registerSupportedMetric(metric);
	const workers = new Map<string, RegisteredWorker>();
	let workerNumber = 0;
	let activeEpoch: number | null = null;
	let activeStartAtMs: number | null = null;
	let activeWorkerIds = new Set<string>();
	let lifecycleInFlight = false;
	let pendingConfirmation: PendingConfirmation | null = null;

	function resolvePendingConfirmation(): void {
		if (!pendingConfirmation || pendingConfirmation.pending.size > 0) return;
		pendingConfirmation.cancelTimeout();
		const confirmation = pendingConfirmation;
		pendingConfirmation = null;
		confirmation.resolve();
	}

	function rejectPendingConfirmation(error: Error): void {
		if (!pendingConfirmation) return;
		pendingConfirmation.cancelTimeout();
		const confirmation = pendingConfirmation;
		pendingConfirmation = null;
		confirmation.reject(error);
	}

	function settleConfirmation(
		workerId: string,
		command: PendingConfirmation["command"],
		epoch: number,
	): void {
		if (!pendingConfirmation) return;
		if (
			pendingConfirmation.command !== command ||
			pendingConfirmation.epoch !== epoch
		)
			return;
		pendingConfirmation.pending.delete(workerId);
		resolvePendingConfirmation();
	}

	function awaitWorkerConfirmation(
		command: PendingConfirmation["command"],
		epoch: number,
		workerIds: Iterable<string>,
		signal?: PerformanceSignal,
	): Promise<void> {
		if (pendingConfirmation) {
			return Promise.reject(
				new Error("performance measurement command is already pending"),
			);
		}
		const pending = new Set(workerIds);
		if (pending.size === 0) return Promise.resolve();
		const completion = Promise.withResolvers<void>();
		const timeout = setTimeout(() => {
			const waiting = pendingConfirmation;
			if (!waiting) return;
			pendingConfirmation = null;
			waiting.reject(
				new Error(
					`performance workers did not acknowledge ${command}: ${[...waiting.pending].join(", ")}`,
				),
			);
		}, 5_000);
		pendingConfirmation = {
			command,
			epoch,
			pending,
			resolve: completion.resolve,
			reject: completion.reject,
			cancelTimeout() {
				clearTimeout(timeout);
			},
		};
		if (signal) {
			for (const workerId of [...pending]) {
				const registration = workers.get(workerId);
				if (!registration) {
					pending.delete(workerId);
					continue;
				}
				try {
					registration.worker.postMessage(signal);
				} catch (error) {
					rejectPendingConfirmation(
						error instanceof Error ? error : new Error(String(error)),
					);
					break;
				}
			}
			resolvePendingConfirmation();
		}
		return completion.promise;
	}

	function updateWorkerMetrics(
		workerId: string,
		registration: RegisteredWorker,
		signal: PerformanceSignal,
	): void {
		for (const metric of workerMetricsFromSignal(workerId, signal)) {
			registration.metrics.add(metric);
			observer.registerSupportedMetric(metric);
		}
	}

	function ingestWorkerSamples(
		workerId: string,
		registration: RegisteredWorker,
		signal: PerformanceSignal,
	): void {
		updateWorkerMetrics(workerId, registration, signal);
		const samples = workerSamplesFromDrain(workerId, signal);
		for (const metric of performanceMetrics) {
			for (const at of samples[metric]) {
				observer.recordWorker(workerId, signal.epoch, metric, at);
			}
		}
	}

	function unregisterWorker(workerId: string): void {
		if (!workers.delete(workerId)) return;
		activeWorkerIds.delete(workerId);
		if (!pendingConfirmation) return;
		pendingConfirmation.pending.delete(workerId);
		resolvePendingConfirmation();
	}

	function registerWorker(
		worker: WorkerRegistration,
		receive: (listener: (event: MessageEvent<unknown>) => void) => void,
	): void {
		const workerId = `worker-${workerNumber}`;
		workerNumber += 1;
		const registration: RegisteredWorker = {
			worker,
			ready: false,
			metrics: new Set<PerformanceMetric>(),
		};
		workers.set(workerId, registration);
		const terminate = worker.terminate;
		worker.terminate = () => {
			unregisterWorker(workerId);
			return terminate.call(worker);
		};
		receive((event) => {
			if (!isPerformanceSignal(event.data)) return;
			event.stopImmediatePropagation();
			if (workers.get(workerId) !== registration) return;
			if (event.data.command === "ready") {
				try {
					updateWorkerMetrics(workerId, registration, event.data);
					registration.ready = true;
				} catch {
					registration.ready = false;
				}
				return;
			}
			if (event.data.command === "measureStartAck") {
				try {
					updateWorkerMetrics(workerId, registration, event.data);
					settleConfirmation(workerId, "measureStartAck", event.data.epoch);
				} catch (error) {
					rejectPendingConfirmation(
						error instanceof Error ? error : new Error(String(error)),
					);
				}
				return;
			}
			if (event.data.command !== "drain") return;
			if (
				!pendingConfirmation ||
				pendingConfirmation.command !== "drain" ||
				pendingConfirmation.epoch !== event.data.epoch ||
				!pendingConfirmation.pending.has(workerId)
			) {
				return;
			}
			try {
				ingestWorkerSamples(workerId, registration, event.data);
				settleConfirmation(workerId, "drain", event.data.epoch);
			} catch (error) {
				rejectPendingConfirmation(
					error instanceof Error ? error : new Error(String(error)),
				);
			}
		});
	}

	const browserScope = scope as typeof globalThis & { Worker?: typeof Worker };
	const NativeWorker = browserScope.Worker;
	if (NativeWorker) {
		browserScope.Worker = new Proxy(NativeWorker, {
			construct(target, argumentsList, newTarget) {
				const worker = Reflect.construct(
					target,
					argumentsList,
					newTarget,
				) as WorkerRegistration & {
					addEventListener(
						type: "message",
						listener: (event: MessageEvent<unknown>) => void,
					): void;
				};
				registerWorker(worker, (listener) =>
					worker.addEventListener("message", listener),
				);
				return worker;
			},
		}) as typeof Worker;
	}

	const api: PerformanceApi = {
		async begin(options = {}) {
			if (lifecycleInFlight || activeEpoch !== null) {
				throw new Error("performance measurement is already active or pending");
			}
			lifecycleInFlight = true;
			const epoch = observer.epoch() + 1;
			const workerStartAtMs = epochNow();
			activeEpoch = epoch;
			activeWorkerIds = new Set(
				[...workers].flatMap(([workerId, registration]) =>
					registration.ready ? [workerId] : [],
				),
			);
			let observerStarted = false;
			try {
				await awaitWorkerConfirmation(
					"measureStartAck",
					epoch,
					activeWorkerIds,
					{
						type: performanceMessageType,
						command: "measureStart",
						epoch,
						startedAtMs: workerStartAtMs,
					},
				);
				observer.begin(options);
				observerStarted = true;
				if (observer.epoch() !== epoch) {
					throw new Error("performance observer epoch advanced unexpectedly");
				}
				activeStartAtMs = observer.snapshot().window.startedAtMs;
				if (activeStartAtMs === null)
					throw new Error("performance observer did not start");
			} catch (error) {
				if (observerStarted) observer.stop();
				activeEpoch = null;
				activeStartAtMs = null;
				activeWorkerIds.clear();
				throw error;
			} finally {
				lifecycleInFlight = false;
			}
		},
		async stop() {
			if (lifecycleInFlight) {
				throw new Error("performance measurement operation is already pending");
			}
			if (activeEpoch === null) return;
			lifecycleInFlight = true;
			try {
				const epoch = activeEpoch;
				const workerIds = new Set(activeWorkerIds);
				observer.stop();
				const stoppedAtMs = observer.snapshot().window.stoppedAtMs;
				activeEpoch = null;
				activeStartAtMs = null;
				if (stoppedAtMs === null)
					throw new Error("performance observer did not stop");
				await awaitWorkerConfirmation("drain", epoch, workerIds, {
					type: performanceMessageType,
					command: "measureStop",
					epoch,
					stoppedAtMs,
				});
			} finally {
				activeWorkerIds.clear();
				lifecycleInFlight = false;
			}
		},
		snapshot() {
			return observer.snapshot();
		},
	};
	scope.__rimecutPerformanceObserver = observer;
	scope.__rimecutPerformance = api;
	return api;
}

declare global {
	interface Window {
		__rimecutPerformance?: PerformanceApi;
	}
}
