import { describe, expect, test } from "bun:test";
import { createPerformanceObserver } from "./observer";
import type { PerformanceClock } from "./observer";

class FakeClock implements PerformanceClock {
	public at = 0;

	now(): number {
		return this.at;
	}

	advance(milliseconds: number): void {
		this.at += milliseconds;
	}
}

describe("performance observer", () => {
	test("counts only semantic ticks recorded inside the measured wall window", () => {
		const clock = new FakeClock();
		const observer = createPerformanceObserver({ clock, bucketMs: 1_000 });

		observer.record("raf");
		observer.begin();
		observer.record("raf");
		clock.advance(16);
		observer.record("raf");
		observer.record("preview");
		clock.advance(16);
		observer.record("decoder");
		observer.record("compositor");
		observer.stop();
		observer.record("preview");

		expect(observer.snapshot()).toMatchObject({
			rawEvents: {
				rafCallbacks: 2,
				previewFrames: 1,
				decoderFrames: 1,
				compositorFrames: 1,
			},
			trace: { rafIntervalsMs: [16] },
		});
	});

	test("groups active-window ticks into stable wall-clock buckets", () => {
		const clock = new FakeClock();
		const observer = createPerformanceObserver({ clock, bucketMs: 1_000 });

		observer.begin();
		observer.record("raf");
		clock.advance(999);
		observer.record("preview");
		clock.advance(1);
		observer.record("decoder");
		clock.advance(1_000);
		observer.record("compositor");
		clock.advance(1);
		observer.stop();

		expect(observer.snapshot().buckets).toEqual([
			{
				startMs: 0,
				endMs: 1_000,
				rawEvents: {
					rafCallbacks: 1,
					previewFrames: 1,
					decoderFrames: 0,
					compositorFrames: 0,
				},
			},
			{
				startMs: 1_000,
				endMs: 2_000,
				rawEvents: {
					rafCallbacks: 0,
					previewFrames: 0,
					decoderFrames: 1,
					compositorFrames: 0,
				},
			},
			{
				startMs: 2_000,
				endMs: 2_001,
				rawEvents: {
					rafCallbacks: 0,
					previewFrames: 0,
					decoderFrames: 0,
					compositorFrames: 1,
				},
			},
		]);
	});

	test("aggregates matching worker epochs and rejects stale worker ticks", () => {
		const clock = new FakeClock();
		const observer = createPerformanceObserver({ clock });

		observer.begin();
		const epoch = observer.epoch();
		observer.recordWorker("worker-1", epoch, "decoder", 0);
		observer.recordWorker("worker-1", epoch - 1, "decoder", 0);
		observer.recordWorker("worker-2", epoch, "compositor", 0);
		observer.stop();

		expect(observer.snapshot()).toMatchObject({
			rawEvents: {
				decoderFrames: 1,
				compositorFrames: 1,
			},
			workers: {
				count: 2,
				byWorker: {
					"worker-1": { decoderFrames: 1 },
					"worker-2": { compositorFrames: 1 },
				},
			},
		});
	});

	test("retains zero-valued counters for an empty measurement window", () => {
		const clock = new FakeClock();
		const observer = createPerformanceObserver({ clock });

		observer.begin();
		clock.advance(10);
		observer.stop();

		expect(observer.snapshot()).toMatchObject({
			rawEvents: {
				rafCallbacks: 0,
				previewFrames: 0,
				decoderFrames: 0,
				compositorFrames: 0,
				intervalSamples: { raf: [], preview: [], decoder: [], compositor: [] },
			},
		});
	});

	test("uses the same epoch-based clock for main and worker samples", () => {
		const clock = new FakeClock();
		clock.at = 1_700_000_000_000;
		const observer = createPerformanceObserver({ clock, bucketMs: 1_000 });

		observer.begin();
		const epoch = observer.epoch();
		observer.record("raf");
		clock.advance(16);
		observer.recordWorker("worker-1", epoch, "decoder", clock.now());
		clock.advance(16);
		observer.stop();

		expect(observer.snapshot()).toMatchObject({
			window: {
				startedAtMs: 1_700_000_000_000,
				stoppedAtMs: 1_700_000_000_032,
				durationMs: 32,
			},
			rawEvents: { rafCallbacks: 1, decoderFrames: 1 },
			buckets: [
				{
					startMs: 1_700_000_000_000,
					endMs: 1_700_000_000_032,
					rawEvents: {
						rafCallbacks: 1,
						previewFrames: 0,
						decoderFrames: 1,
						compositorFrames: 0,
					},
				},
			],
		});
	});

	test("clamps overdue windows and excludes samples at the fixed end", () => {
		const clock = new FakeClock();
		clock.at = 1_000;
		const observer = createPerformanceObserver({ clock });

		observer.begin({ durationMs: 50 });
		const epoch = observer.epoch();
		observer.record("raf");
		clock.advance(25);
		observer.recordWorker("worker-1", epoch, "decoder", clock.now());
		clock.advance(25);
		observer.record("preview");
		observer.recordWorker("worker-1", epoch, "compositor", clock.now());
		clock.advance(75);

		expect(observer.snapshot()).toMatchObject({
			window: {
				startedAtMs: 1_000,
				stoppedAtMs: 1_050,
				durationMs: 50,
			},
			rawEvents: {
				rafCallbacks: 1,
				previewFrames: 0,
				decoderFrames: 1,
				compositorFrames: 0,
			},
		});

		observer.stop();
		expect(observer.snapshot().window).toMatchObject({
			stoppedAtMs: 1_050,
			durationMs: 50,
		});
	});

	test("stops before the fixed end when requested", () => {
		const clock = new FakeClock();
		const observer = createPerformanceObserver({ clock });

		observer.begin({ durationMs: 50 });
		clock.advance(20);
		observer.stop();

		expect(observer.snapshot().window).toMatchObject({
			stoppedAtMs: 20,
			durationMs: 20,
		});
	});

	test("reports declared metric support without samples", () => {
		const observer = createPerformanceObserver();

		observer.registerSupportedMetric("preview");

		expect(observer.snapshot().supportedMetrics).toEqual(["preview"]);
	});
});
