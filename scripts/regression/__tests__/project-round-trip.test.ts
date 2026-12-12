import { describe, expect, test } from "bun:test";
import {
	compareProjectRoundTrip,
	IGNORED_METADATA_FIELDS,
} from "../project-round-trip";

const base = {
	metadata: {
		id: "abc",
		name: "Fixture",
		duration: { framesPerSecond: 60000, denominator: 1001, frameIndex: 0 },
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	},
	scenes: [{ id: "s0", tracks: [] }],
	settings: {
		fps: { framesPerSecond: 60000, denominator: 1001 },
		canvasSize: { width: 1920, height: 1080 },
		background: { kind: "color", value: "#000" },
	},
};

describe("compareProjectRoundTrip", () => {
	test("returns { equal: true } when re-serialised equals the reference", () => {
		expect(
			compareProjectRoundTrip(base, structuredClone(base)),
		).toEqual({ equal: true, diffs: [] });
	});

	test("ignores updatedAt / commandHistory drift by default", () => {
		const drifted = structuredClone(base);
		drifted.metadata.updatedAt = "2027-05-05T05:05:05.000Z";
		expect(
			compareProjectRoundTrip(base, drifted).equal,
		).toBe(true);
		expect(IGNORED_METADATA_FIELDS).toContain("updatedAt");
	});

	test("reports the first structural mismatch as an equal:false diff entry", () => {
		const drifted = structuredClone(base);
		drifted.settings.canvasSize.width = 3840;
		const result = compareProjectRoundTrip(base, drifted);
		expect(result.equal).toBe(false);
		expect(result.diffs[0]).toEqual({
			path: "settings.canvasSize.width",
			reference: 1920,
			candidate: 3840,
		});
	});

	test("caps the diff list length so a wildly-different project stays readable", () => {
		const drifted = structuredClone(base);
		drifted.scenes = Array.from({ length: 100 }, (_unused, index) => ({
			id: `wrong-${index}`,
			tracks: [],
		}));
		const result = compareProjectRoundTrip(base, drifted, { maxDiffs: 3 });
		expect(result.equal).toBe(false);
		expect(result.diffs.length).toBeLessThanOrEqual(3);
	});
});
