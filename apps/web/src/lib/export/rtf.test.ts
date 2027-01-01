import { describe, expect, test } from "bun:test";
import {
	DEFAULT_EXPORT_RTF_WINDOW_MS,
	ExportRtfTracker,
	formatExportRtf,
} from "./rtf";

describe("ExportRtfTracker", () => {
	test("returns null before measurable media progress and computes wall/media RTF", () => {
		const tracker = new ExportRtfTracker();
		expect(tracker.getRtf()).toBeNull();
		expect(
			tracker.record({
				completedMicroseconds: 0,
				totalMicroseconds: 10_000_000,
				status: "queued",
				nowMs: 1_000,
			}),
		).toBeNull();
		expect(
			tracker.record({
				completedMicroseconds: 0,
				totalMicroseconds: 10_000_000,
				status: "running",
				nowMs: 1_200,
			}),
		).toBeNull();

		// 500ms wall time for 1s exported media => RTF = 0.50 (faster than real time)
		const faster = tracker.record({
			completedMicroseconds: 1_000_000,
			totalMicroseconds: 10_000_000,
			status: "running",
			nowMs: 1_700,
		});
		expect(faster).toBeCloseTo(0.5, 6);
		expect(tracker.getRtf()).toBeCloseTo(0.5, 6);
	});

	test("reports RTF > 1 when export is slower than real-time playback", () => {
		const tracker = new ExportRtfTracker();
		tracker.record({
			completedMicroseconds: 0,
			totalMicroseconds: 5_000_000,
			status: "running",
			nowMs: 0,
		});

		// 2000ms wall time for 1s exported output => RTF = 2.0
		const slower = tracker.record({
			completedMicroseconds: 1_000_000,
			totalMicroseconds: 5_000_000,
			status: "running",
			nowMs: 2_000,
		});
		expect(slower).toBeCloseTo(2.0, 6);
	});

	test("uses a 5-second rolling sliding window with boundary interpolation", () => {
		expect(DEFAULT_EXPORT_RTF_WINDOW_MS).toBe(5_000);
		const tracker = new ExportRtfTracker();
		tracker.record({
			completedMicroseconds: 0,
			totalMicroseconds: 20_000_000,
			status: "running",
			nowMs: 0,
		});

		// Phase 1 (0..5s): 2s of media per 1s wall => RTF = 0.5
		for (let t = 500; t <= 5_000; t += 500) {
			const rtf = tracker.record({
				completedMicroseconds: t * 2_000,
				totalMicroseconds: 20_000_000,
				status: "running",
				nowMs: t,
			});
			expect(rtf).toBeCloseTo(0.5, 6);
		}

		// Phase 2 (5..10s): 0.5s of media per 1s wall => RTF = 2.0
		// Halfway at t=7.5s: window [2.5s..7.5s] spans 5s media (phase 1) + 1.25s (phase 2) = 6.25s => 5 / 6.25 = 0.8
		let rtfAt7500: number | null = null;
		let rtfAt10000: number | null = null;
		for (let t = 5_500; t <= 10_000; t += 500) {
			const phase2ElapsedMs = t - 5_000;
			const mediaUs = 10_000_000 + phase2ElapsedMs * 500;
			const rtf = tracker.record({
				completedMicroseconds: mediaUs,
				totalMicroseconds: 20_000_000,
				status: "running",
				nowMs: t,
			});
			if (t === 7_500) rtfAt7500 = rtf;
			if (t === 10_000) rtfAt10000 = rtf;
		}
		expect(rtfAt7500).toBeCloseTo(0.8, 6);
		expect(rtfAt10000).toBeCloseTo(2.0, 6);
	});

	test("measures against final output duration (post-retime) rather than source duration", () => {
		const tracker = new ExportRtfTracker();
		// Example: 10s source sped up 2x => 5s final timeline output duration
		tracker.record({
			completedMicroseconds: 0,
			totalMicroseconds: 5_000_000,
			status: "running",
			nowMs: 100,
		});
		// Exporting the full 5s output in 2.5s wall time => RTF = 2.5 / 5.0 = 0.50
		const rtf = tracker.record({
			completedMicroseconds: 5_000_000,
			totalMicroseconds: 5_000_000,
			status: "running",
			nowMs: 2_600,
		});
		expect(rtf).toBeCloseTo(0.5, 6);
	});

	test("does not overwrite initial running anchor on repeated zero-progress polls", () => {
		const tracker = new ExportRtfTracker();
		tracker.record({
			completedMicroseconds: 0,
			totalMicroseconds: 10_000_000,
			status: "queued",
			nowMs: 0,
		});
		tracker.record({
			completedMicroseconds: 0,
			totalMicroseconds: 10_000_000,
			status: "running",
			nowMs: 100,
		});
		// Subsequent 100ms polls while frame 0 is still rendering
		tracker.record({
			completedMicroseconds: 0,
			totalMicroseconds: 10_000_000,
			status: "running",
			nowMs: 200,
		});
		tracker.record({
			completedMicroseconds: 0,
			totalMicroseconds: 10_000_000,
			status: "running",
			nowMs: 1_000,
		});

		// First frame finishes at t=1100 (1000ms after entering running) for 0.5s media => RTF = 2.0
		const rtf = tracker.record({
			completedMicroseconds: 500_000,
			totalMicroseconds: 10_000_000,
			status: "running",
			nowMs: 1_100,
		});
		expect(rtf).toBeCloseTo(2.0, 6);
	});

	test("preserves steady RTF on unchanged media progress during audio steps, polls, and finalizing", () => {
		const tracker = new ExportRtfTracker();
		tracker.record({
			completedMicroseconds: 0,
			totalMicroseconds: 2_000_000,
			status: "running",
			nowMs: 0,
		});
		const active = tracker.record({
			completedMicroseconds: 2_000_000,
			totalMicroseconds: 2_000_000,
			status: "running",
			nowMs: 1_500,
		});
		expect(active).toBeCloseTo(0.75, 6);

		// Finalizing takes an extra 3 seconds with completedMicroseconds unchanged at 100%
		const duringFinalize = tracker.record({
			completedMicroseconds: 2_000_000,
			totalMicroseconds: 2_000_000,
			status: "running",
			nowMs: 4_500,
		});
		expect(duringFinalize).toBeCloseTo(0.75, 6);

		const onSucceeded = tracker.record({
			completedMicroseconds: 2_000_000,
			totalMicroseconds: 2_000_000,
			status: "succeeded",
			nowMs: 5_000,
		});
		expect(onSucceeded).toBeCloseTo(0.75, 6);
	});

	test("handles a single slow frame longer than the 5s window without NaN or zero division", () => {
		const tracker = new ExportRtfTracker();
		tracker.record({
			completedMicroseconds: 0,
			totalMicroseconds: 10_000_000,
			status: "running",
			nowMs: 0,
		});
		// 8s wall time for 0.1s media => RTF = 80.0
		const rtf = tracker.record({
			completedMicroseconds: 100_000,
			totalMicroseconds: 10_000_000,
			status: "running",
			nowMs: 8_000,
		});
		expect(rtf).toBeCloseTo(80, 6);
	});

	test("resets cleanly if media progress restarts backwards after fallback", () => {
		const tracker = new ExportRtfTracker();
		tracker.record({ completedMicroseconds: 0, status: "running", nowMs: 0 });
		expect(
			tracker.record({
				completedMicroseconds: 1_000_000,
				status: "running",
				nowMs: 500,
			}),
		).toBeCloseTo(0.5, 6);

		// Progress resets to 0
		expect(
			tracker.record({
				completedMicroseconds: 0,
				status: "running",
				nowMs: 1_000,
			}),
		).toBeNull();
		expect(
			tracker.record({
				completedMicroseconds: 500_000,
				status: "running",
				nowMs: 2_000,
			}),
		).toBeCloseTo(2.0, 6);
	});

	test("ignores failed, cancelled, negative, and non-finite inputs", () => {
		const tracker = new ExportRtfTracker();
		tracker.record({ completedMicroseconds: 0, status: "running", nowMs: 0 });
		expect(
			tracker.record({
				completedMicroseconds: 1_000_000,
				status: "running",
				nowMs: 1_000,
			}),
		).toBeCloseTo(1.0, 6);

		expect(
			tracker.record({
				completedMicroseconds: -100,
				status: "running",
				nowMs: 2_000,
			}),
		).toBeCloseTo(1.0, 6);
		expect(
			tracker.record({
				completedMicroseconds: Number.NaN,
				status: "running",
				nowMs: 2_000,
			}),
		).toBeCloseTo(1.0, 6);
		expect(
			tracker.record({
				completedMicroseconds: 2_000_000,
				status: "cancelled",
				nowMs: 3_000,
			}),
		).toBeCloseTo(1.0, 6);
		expect(
			tracker.record({
				completedMicroseconds: 2_000_000,
				status: "failed",
				nowMs: 3_000,
			}),
		).toBeCloseTo(1.0, 6);
	});
});

describe("formatExportRtf", () => {
	test("formats pending, ultra-fast, and normal RTF values cleanly", () => {
		expect(formatExportRtf(null)).toBe("—");
		expect(formatExportRtf(0)).toBe("—");
		expect(formatExportRtf(-1)).toBe("—");
		expect(formatExportRtf(Number.NaN)).toBe("—");
		expect(formatExportRtf(Number.POSITIVE_INFINITY)).toBe("—");
		expect(formatExportRtf(0.004)).toBe("<0.01");
		expect(formatExportRtf(0.5)).toBe("0.50");
		expect(formatExportRtf(1.456)).toBe("1.46");
		expect(formatExportRtf(12.34)).toBe("12.34");
	});
});
