import { describe, expect, test } from "bun:test";
import { type FrameMeta, verifyPairedInvariant } from "../paired-invariant";

const FPS_60 = 60;
const FRAME_DUR_US = Math.round(1_000_000 / FPS_60);

/**
 * Synthesize a run of `count` metas at 60fps with a keyframe every `gopSize`
 * frames. First frame is always a keyframe. Optional overrides for tsUs
 * per index and forced non-key flags.
 */
function makeMetas({
	count,
	gopSize = 30,
	ptsOffsetUs = 0,
	nonKeyIndexOverrides,
}: {
	count: number;
	gopSize?: number;
	ptsOffsetUs?: number;
	nonKeyIndexOverrides?: readonly number[];
}): FrameMeta[] {
	const metas: FrameMeta[] = [];
	for (let i = 0; i < count; i++) {
		metas.push({
			tsUs: ptsOffsetUs + i * FRAME_DUR_US,
			isKey: nonKeyIndexOverrides?.includes(i) ? false : i % gopSize === 0,
		});
	}
	return metas;
}

describe("verifyPairedInvariant", () => {
	describe("ok cases", () => {
		test("identical panorama-style tracks → ok", () => {
			const m0 = makeMetas({ count: 100, gopSize: 30 });
			const m1 = makeMetas({ count: 100, gopSize: 30 });
			expect(verifyPairedInvariant(m0, m1)).toBe("ok");
		});

		test("frameCount diff = 1 (tail-flush drift) → ok", () => {
			const m0 = makeMetas({ count: 100, gopSize: 30 });
			const m1 = makeMetas({ count: 99, gopSize: 30 });
			expect(verifyPairedInvariant(m0, m1)).toBe("ok");
		});

		test("frameCount diff = 2 (tail-flush drift limit) → ok", () => {
			const m0 = makeMetas({ count: 100, gopSize: 30 });
			const m1 = makeMetas({ count: 98, gopSize: 30 });
			expect(verifyPairedInvariant(m0, m1)).toBe("ok");
		});

		test("PTS delta 100μs (below 500μs threshold) → ok", () => {
			const m0 = makeMetas({ count: 60, gopSize: 30 });
			const m1 = makeMetas({ count: 60, gopSize: 30, ptsOffsetUs: 100 });
			expect(verifyPairedInvariant(m0, m1)).toBe("ok");
		});

		test("short tracks (< sample window) → ok when aligned", () => {
			const m0 = makeMetas({ count: 5, gopSize: 5 });
			const m1 = makeMetas({ count: 5, gopSize: 5 });
			expect(verifyPairedInvariant(m0, m1)).toBe("ok");
		});
	});

	describe("degraded cases", () => {
		test("frameCount diff = 3 → degraded", () => {
			const m0 = makeMetas({ count: 100, gopSize: 30 });
			const m1 = makeMetas({ count: 97, gopSize: 30 });
			expect(verifyPairedInvariant(m0, m1)).toBe("degraded");
		});

		test("empty track0 → degraded", () => {
			expect(verifyPairedInvariant([], makeMetas({ count: 5 }))).toBe(
				"degraded",
			);
		});

		test("empty track1 → degraded", () => {
			expect(verifyPairedInvariant(makeMetas({ count: 5 }), [])).toBe(
				"degraded",
			);
		});

		test("PTS delta 2ms (well above 500μs threshold) → degraded", () => {
			const m0 = makeMetas({ count: 60, gopSize: 30 });
			const m1 = makeMetas({ count: 60, gopSize: 30, ptsOffsetUs: 2000 });
			expect(verifyPairedInvariant(m0, m1)).toBe("degraded");
		});

		test("PTS delta 501μs (just above threshold) → degraded", () => {
			const m0 = makeMetas({ count: 60, gopSize: 30 });
			const m1 = makeMetas({ count: 60, gopSize: 30, ptsOffsetUs: 501 });
			expect(verifyPairedInvariant(m0, m1)).toBe("degraded");
		});

		test("keyframe position mismatch inside sample window → degraded", () => {
			const m0 = makeMetas({ count: 60, gopSize: 30 });
			const m1 = makeMetas({
				count: 60,
				gopSize: 30,
				nonKeyIndexOverrides: [30],
			});
			expect(verifyPairedInvariant(m0, m1)).toBe("degraded");
		});

		test("keyframe interval mismatch (GOP 30 vs GOP 60) → degraded", () => {
			const m0 = makeMetas({ count: 100, gopSize: 30 });
			const m1 = makeMetas({ count: 100, gopSize: 60 });
			expect(verifyPairedInvariant(m0, m1)).toBe("degraded");
		});
	});

	describe("boundary behavior", () => {
		test("sample window caps at 60 frames — mismatch beyond index 60 → ok", () => {
			// Panorama cameras diverge only at frame 0 if at all. This test
			// documents the *design choice* that trailing mismatches (past the
			// 60-frame head sample) don't trigger degrade.
			const m0 = makeMetas({ count: 150, gopSize: 30 });
			const m1: FrameMeta[] = m0.map((meta, i) =>
				i >= 60 ? { ...meta, tsUs: meta.tsUs + 5000 } : meta,
			);
			expect(verifyPairedInvariant(m0, m1)).toBe("ok");
		});
	});
});
