import { describe, expect, it } from "bun:test";
import { buildYoloTrackingResult } from "../yolo-result";

describe("buildYoloTrackingResult", () => {
	it("uses the detector-corrected bbox without additional extrapolation", () => {
		const result = buildYoloTrackingResult({
			frame: 18,
			time: 0.6,
			track: {
				trackId: 7,
				bbox: [0.1, 0.2, 0.3, 0.5],
				score: 0.9,
				classId: 0,
			},
			classLabel: "person",
		});

		expect(result.bbox).toEqual([0.1, 0.2, 0.3, 0.5]);
	});
});
