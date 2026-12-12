export const performanceMetrics = [
	"raf",
	"preview",
	"decoder",
	"compositor",
] as const;

export type PerformanceMetric = (typeof performanceMetrics)[number];

type RawEvents = {
	rafCallbacks: number;
	previewFrames: number;
	decoderFrames: number;
	compositorFrames: number;
	intervalSamples: Record<PerformanceMetric, number[]>;
};

type Bucket = {
	startMs: number;
	endMs: number;
	rawEvents: Omit<RawEvents, "intervalSamples">;
};

type WorkerSummary = {
	count: number;
	byWorker: Record<string, Partial<Omit<RawEvents, "intervalSamples">>>;
};

export type PerformanceSnapshot = {
	window: {
		startedAtMs: number | null;
		stoppedAtMs: number | null;
		durationMs: number;
		epoch: number;
	};
	rawEvents: RawEvents;
	trace: {
		rafIntervalsMs: number[];
	};
	buckets: Bucket[];
	workers: WorkerSummary;
	supportedMetrics: PerformanceMetric[];
};

export interface PerformanceClock {
	now(): number;
}

export type PerformanceObserverOptions = {
	clock?: PerformanceClock;
	bucketMs?: number;
};

type TickEvent = {
	metric: PerformanceMetric;
	at: number;
	workerId?: string;
};

const metricCounterNames: Record<
	PerformanceMetric,
	keyof Omit<RawEvents, "intervalSamples">
> = {
	raf: "rafCallbacks",
	preview: "previewFrames",
	decoder: "decoderFrames",
	compositor: "compositorFrames",
};

function createRawEvents(): RawEvents {
	return {
		rafCallbacks: 0,
		previewFrames: 0,
		decoderFrames: 0,
		compositorFrames: 0,
		intervalSamples: {
			raf: [],
			preview: [],
			decoder: [],
			compositor: [],
		},
	};
}

function createCounterRecord(): Omit<RawEvents, "intervalSamples"> {
	return {
		rafCallbacks: 0,
		previewFrames: 0,
		decoderFrames: 0,
		compositorFrames: 0,
	};
}

function browserClock(): PerformanceClock {
	return {
		now() {
			return performance.timeOrigin + performance.now();
		},
	};
}

export class PerformanceObserver {
	private readonly clock: PerformanceClock;
	private readonly bucketMs: number;
	private readonly events: TickEvent[] = [];
	private active = false;
	private startedAtMs: number | null = null;
	private stoppedAtMs: number | null = null;
	private fixedEndAtMs: number | null = null;
	private measurementEpoch = 0;
	private readonly supportedMetrics = new Set<PerformanceMetric>();

	constructor(options: PerformanceObserverOptions = {}) {
		this.clock = options.clock ?? browserClock();
		this.bucketMs = options.bucketMs ?? 1_000;
		if (!Number.isFinite(this.bucketMs) || this.bucketMs <= 0) {
			throw new Error("bucketMs must be a positive finite number");
		}
	}

	begin({
		reset = true,
		durationMs,
	}: {
		reset?: boolean;
		durationMs?: number;
	} = {}): void {
		if (
			durationMs !== undefined &&
			(!Number.isFinite(durationMs) || durationMs <= 0)
		) {
			throw new Error("durationMs must be a positive finite number");
		}
		if (reset) this.events.length = 0;
		this.measurementEpoch += 1;
		this.startedAtMs = this.clock.now();
		this.stoppedAtMs = null;
		this.fixedEndAtMs =
			durationMs === undefined ? null : this.startedAtMs + durationMs;
		this.active = true;
	}

	stop(): void {
		if (!this.active) return;
		this.stoppedAtMs =
			this.fixedEndAtMs === null
				? this.clock.now()
				: Math.min(this.clock.now(), this.fixedEndAtMs);
		this.active = false;
	}

	epoch(): number {
		return this.measurementEpoch;
	}

	registerSupportedMetric(metric: PerformanceMetric): void {
		this.supportedMetrics.add(metric);
	}
	record(metric: PerformanceMetric): void {
		if (!this.active) return;
		const at = this.clock.now();
		if (this.fixedEndAtMs !== null && at >= this.fixedEndAtMs) return;
		this.events.push({ metric, at });
	}

	recordWorker(
		workerId: string,
		epoch: number,
		metric: PerformanceMetric,
		sourceAtMs: number,
	): void {
		if (!Number.isFinite(sourceAtMs) || epoch !== this.measurementEpoch) return;
		if (this.startedAtMs === null || sourceAtMs < this.startedAtMs) return;
		if (this.fixedEndAtMs !== null && sourceAtMs >= this.fixedEndAtMs) return;
		const endedAtMs = this.stoppedAtMs ?? this.clock.now();
		if (sourceAtMs > endedAtMs) return;
		this.events.push({ metric, at: sourceAtMs, workerId });
	}

	snapshot(): PerformanceSnapshot {
		const endedAtMs =
			this.stoppedAtMs ??
			(this.active
				? this.fixedEndAtMs === null
					? this.clock.now()
					: Math.min(this.clock.now(), this.fixedEndAtMs)
				: null);
		const rawEvents = createRawEvents();
		const workers: WorkerSummary = { count: 0, byWorker: {} };
		const eventsByMetric: Record<PerformanceMetric, TickEvent[]> = {
			raf: [],
			preview: [],
			decoder: [],
			compositor: [],
		};
		for (const event of this.events) {
			const counterName = metricCounterNames[event.metric];
			rawEvents[counterName] += 1;
			eventsByMetric[event.metric].push(event);
			if (event.workerId) {
				if (!workers.byWorker[event.workerId])
					workers.byWorker[event.workerId] = {};
				const worker = workers.byWorker[event.workerId];
				worker[counterName] = (worker[counterName] ?? 0) + 1;
			}
		}
		for (const metric of performanceMetrics) {
			const events = eventsByMetric[metric].sort(
				(left, right) => left.at - right.at,
			);
			for (let index = 1; index < events.length; index += 1) {
				rawEvents.intervalSamples[metric].push(
					events[index].at - events[index - 1].at,
				);
			}
		}
		workers.count = Object.keys(workers.byWorker).length;
		return {
			window: {
				startedAtMs: this.startedAtMs,
				stoppedAtMs: endedAtMs,
				durationMs:
					this.startedAtMs === null || endedAtMs === null
						? 0
						: Math.max(0, endedAtMs - this.startedAtMs),
				epoch: this.measurementEpoch,
			},
			rawEvents,
			trace: { rafIntervalsMs: [...rawEvents.intervalSamples.raf] },
			buckets: this.createBuckets(endedAtMs),
			workers,
			supportedMetrics: performanceMetrics.filter((metric) =>
				this.supportedMetrics.has(metric),
			),
		};
	}

	private createBuckets(endedAtMs: number | null): Bucket[] {
		const startedAtMs = this.startedAtMs;
		if (startedAtMs === null || endedAtMs === null) return [];
		const bucketCount = Math.max(
			1,
			Math.ceil((endedAtMs - startedAtMs) / this.bucketMs),
		);
		const buckets: Bucket[] = Array.from(
			{ length: bucketCount },
			(_, index) => {
				const startMs = startedAtMs + index * this.bucketMs;
				return {
					startMs,
					endMs: Math.min(startMs + this.bucketMs, endedAtMs),
					rawEvents: createCounterRecord(),
				};
			},
		);
		for (const event of this.events) {
			const index = Math.min(
				bucketCount - 1,
				Math.max(0, Math.floor((event.at - startedAtMs) / this.bucketMs)),
			);
			const counterName = metricCounterNames[event.metric];
			buckets[index].rawEvents[counterName] += 1;
		}
		return buckets;
	}
}

export function createPerformanceObserver(
	options: PerformanceObserverOptions = {},
): PerformanceObserver {
	return new PerformanceObserver(options);
}
