import { expect, test } from "bun:test";
import type { TrackerUpdate } from "@rimecut/tracking-contract";
import { normalizeTrackerUpdate } from "./tracking-update";

test("keeps a YOLO bbox update active when it has no point payload", () => {
	const update: TrackerUpdate = {
		targetId: "region-1",
		frame: 1000,
		time: 1,
		points: [],
		bbox: { x: 0.2, y: 0.3, width: 0.4, height: 0.25 },
		confidence: 0.91,
		classLabel: "person",
		lost: false,
	};

	expect(normalizeTrackerUpdate(update)).toEqual({
		lost: false,
		result: {
			frame: 1000,
			time: 1,
			points: [],
			bbox: [0.2, 0.3, 0.6000000000000001, 0.55],
			classLabel: "person",
		},
	});
});

test("recognizes a bbox-only tracking result as an active ROI", async () => {
	const { isActiveRegionTrackingResult } = await import("./tracking-update");
	expect(
		isActiveRegionTrackingResult({
			frame: 1000,
			time: 1,
			points: [],
			bbox: [0.2, 0.3, 0.6, 0.55],
		}),
	).toBe(true);
});
