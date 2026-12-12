import { describe, expect, it } from "bun:test";
import type { QuaternionSample } from "@rimecut/media-telemetry";
import {
	bearingRad,
	computeNorthOffset,
	headingAtLocalTime,
	lerpAngle,
	projectHeading,
	quatToYawRad,
	type ProjectedHeading,
	type HeadingSample,
} from "../heading-track";

/**
 * `heading-track.ts` layered like `track-projection.ts`: pure functions
 * tested directly (no React, no MapLibre). The quaternion math is the
 * risky bit — a sign flip or a math convention swap breaks the on-map
 * arrow silently, and the wrap-around cases at ±π are exactly where
 * cheap regressions land.
 */

// Helper: build a unit quaternion representing a yaw rotation about
// the world "up" axis, expressed in the fork's mislabelled shape
// (fork.y carries the real Z / up component). See `quatToYawRad`
// docstring for the axis-order rationale.
function qYaw(yaw: number, timestamp_us = 0): QuaternionSample {
	return {
		timestamp_us,
		w: Math.cos(yaw / 2),
		x: 0,
		y: Math.sin(yaw / 2),
		z: 0,
	};
}

describe("quatToYawRad", () => {
	it("returns 0 for the identity quaternion", () => {
		expect(quatToYawRad({ timestamp_us: 0, w: 1, x: 0, y: 0, z: 0 })).toBe(0);
	});

	it("recovers positive yaw from a pure up-axis rotation", () => {
		expect(quatToYawRad(qYaw(0.5))).toBeCloseTo(0.5, 9);
		expect(quatToYawRad(qYaw(1.2))).toBeCloseTo(1.2, 9);
	});

	it("recovers negative yaw from a negative up-axis rotation", () => {
		expect(quatToYawRad(qYaw(-0.7))).toBeCloseTo(-0.7, 9);
	});

	it("stays in (-π, π] for extreme inputs", () => {
		// yaw = 3.0 is representable; yaw = π is the seam.
		const near = quatToYawRad(qYaw(Math.PI - 0.01));
		expect(near).toBeGreaterThan(Math.PI - 0.02);
		expect(near).toBeLessThanOrEqual(Math.PI);
	});
});

describe("lerpAngle", () => {
	it("linearly interpolates in the interior", () => {
		expect(lerpAngle(0, 1, 0.5)).toBeCloseTo(0.5, 9);
	});

	it("takes the short arc across the +π seam", () => {
		// From 3.10 rad → -3.10 rad the short arc is +0.083 (through π),
		// not the long arc through 0 (~6.20).
		const out = lerpAngle(3.1, -3.1, 0.5);
		// Midpoint of the short arc ≈ ±π; either equivalent form is
		// acceptable, but Euclidean average 0 is not.
		expect(Math.abs(Math.abs(out) - Math.PI)).toBeLessThan(0.05);
	});

	it("returns a value inside (-π, π]", () => {
		for (const [a, b] of [
			[0, 0],
			[3, -3],
			[-3, 3],
			[-Math.PI, Math.PI],
		]) {
			for (const u of [0, 0.25, 0.5, 0.75, 1]) {
				const r = lerpAngle(a, b, u);
				expect(r).toBeGreaterThan(-Math.PI - 1e-9);
				expect(r).toBeLessThanOrEqual(Math.PI + 1e-9);
			}
		}
	});
});

describe("projectHeading", () => {
	it("returns an empty projection for an empty input", () => {
		const p = projectHeading([], 0);
		expect(p.samples).toEqual([]);
		expect(p.originUs).toBe(0);
	});

	it("normalizes t_ticks against the supplied origin (not the first sample)", () => {
		// Origin 1_000_000 µs; a sample at 1_500_000 µs → local 500_000 µs
		// → 500_000 * (120000/1e6) = 60_000 ticks.
		const p = projectHeading([qYaw(0, 1_500_000)], 1_000_000);
		expect(p.samples[0].t_ticks).toBe(60_000);
	});

	it("flips sign so positive yaw is clockwise (compass convention)", () => {
		// Camera turned +1 rad CCW in math frame → compass yaw is -1 rad.
		const p = projectHeading([qYaw(1.0)], 0);
		expect(p.samples[0].yawRad).toBeCloseTo(-1.0, 9);
	});

	it("drops non-finite quaternion components", () => {
		const bad: QuaternionSample[] = [
			{ timestamp_us: 0, w: Number.NaN, x: 0, y: 0, z: 1 },
			{ timestamp_us: 1, w: 1, x: 0, y: Number.POSITIVE_INFINITY, z: 0 },
		];
		expect(projectHeading(bad, 0).samples).toEqual([]);
	});

	it("drops zero-norm quaternions (undefined yaw)", () => {
		expect(
			projectHeading([{ timestamp_us: 0, w: 0, x: 0, y: 0, z: 0 }], 0).samples,
		).toEqual([]);
	});

	it("keeps input order — parser guarantees monotonic timestamps", () => {
		const p = projectHeading([qYaw(0, 100), qYaw(0.5, 200), qYaw(1.0, 300)], 0);
		expect(p.samples.map((s) => s.t_ticks)).toEqual([12, 24, 36]);
	});
});

describe("headingAtLocalTime", () => {
	it("preserves video-relative IMU start offsets and irregular sample spacing", () => {
		const h = projectHeading([qYaw(0, 200_000), qYaw(1, 800_000)], 0);
		expect(h.samples[0]?.t_ticks).toBe(24_000);
		expect(headingAtLocalTime(h, 60_000)).toBeCloseTo(-0.5, 9);
	});
	// Explicit ProjectedHeading construction so we test the interpolation
	// contract regardless of how projectHeading composes samples.
	const samples: HeadingSample[] = [
		{ t_ticks: 0, yawRad: 0 },
		{ t_ticks: 1000, yawRad: Math.PI / 2 },
		{ t_ticks: 2000, yawRad: -Math.PI + 0.1 }, // near the seam
	];
	const heading: ProjectedHeading = { samples, originUs: 0 };

	it("returns the exact first sample yaw for t before the track", () => {
		expect(headingAtLocalTime(heading, -50)).toBe(0);
	});

	it("returns the exact last sample yaw for t after the track", () => {
		expect(headingAtLocalTime(heading, 9999)).toBeCloseTo(-Math.PI + 0.1, 9);
	});

	it("interpolates linearly in the interior", () => {
		expect(headingAtLocalTime(heading, 500)).toBeCloseTo(Math.PI / 4, 9);
	});

	it("takes the short arc across the ±π seam", () => {
		// samples[1] = π/2, samples[2] = -π + 0.1 (i.e. just past +π
		// going the other way). Short arc goes through +π, not through
		// 0. Midpoint should be near ±π, not near ~0.
		const out = headingAtLocalTime(heading, 1500);
		if (out === null) throw new Error("expected interpolated heading");
		expect(Math.abs(Math.abs(out) - Math.PI)).toBeLessThan(0.8);
		// And critically, NOT near 0:
		expect(Math.abs(out)).toBeGreaterThan(1.5);
	});

	it("returns null on empty track", () => {
		expect(headingAtLocalTime({ samples: [], originUs: 0 }, 0)).toBeNull();
	});
});

describe("bearingRad", () => {
	it("returns 0 for a step due north", () => {
		expect(bearingRad(31.5, 120.0, 31.51, 120.0)).toBeCloseTo(0, 9);
	});

	it("returns π/2 for a step due east", () => {
		// Small step keeps the great-circle bearing ≈ compass east.
		expect(bearingRad(31.5, 120.0, 31.5, 120.01)).toBeCloseTo(Math.PI / 2, 3);
	});

	it("returns -π/2 for a step due west", () => {
		expect(bearingRad(31.5, 120.0, 31.5, 119.99)).toBeCloseTo(-Math.PI / 2, 3);
	});
});

describe("computeNorthOffset", () => {
	const originHeading: ProjectedHeading = {
		originUs: 0,
		samples: [{ t_ticks: 0, yawRad: 0 }],
	};

	it("calibrates from the first valid fix, skipping pre-lock sentinels and unlocked rows", () => {
		// The (0, 0) sentinel and the unlocked row would otherwise drag the
		// bearing toward Null Island; with them filtered the travel is due
		// east, so a zero-yaw reference needs a +π/2 offset.
		const track = {
			samples: [
				{ t_ticks: 0, lat: 0, lon: 0, isAcquired: false },
				{ t_ticks: 120_000, lat: 0, lon: 0, isAcquired: false },
				{ t_ticks: 240_000, lat: 45.0, lon: -75.0, isAcquired: true },
				{ t_ticks: 360_000, lat: 45.0, lon: -74.99, isAcquired: true },
			],
		};
		const result = computeNorthOffset(track, originHeading);
		expect(result.confident).toBe(true);
		expect(result.offsetRad).toBeCloseTo(Math.PI / 2, 3);
	});

	it("stays uncalibrated with fewer than two valid fixes", () => {
		const track = {
			samples: [
				{ t_ticks: 0, lat: 0, lon: 0, isAcquired: false },
				{ t_ticks: 120_000, lat: 45.0, lon: -75.0, isAcquired: true },
			],
		};
		expect(computeNorthOffset(track, originHeading)).toEqual({
			offsetRad: 0,
			confident: false,
		});
	});

	it("stays uncalibrated when every row is unlocked or non-finite", () => {
		const track = {
			samples: [
				{ t_ticks: 0, lat: Number.NaN, lon: -75.0, isAcquired: true },
				{ t_ticks: 120_000, lat: 45.0, lon: -75.0, isAcquired: false },
			],
		};
		expect(computeNorthOffset(track, originHeading).confident).toBe(false);
	});
});
