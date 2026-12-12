import { describe, expect, it } from "bun:test";
import {
	trackingPointToDisplayPoint,
	trackingPointToPanoramaAngles,
	unwrapPanoramaPan,
} from "./panorama-tracking-projection";

describe("panorama tracking bake geometry", () => {
	it("maps canonical ERP coordinates to panorama pan and tilt", () => {
		expect(trackingPointToPanoramaAngles({ x: 0.75, y: 0.25 })).toEqual({
			pan: -90,
			tilt: -45,
		});
	});

	it("centers the tracked world direction with the baked angles", () => {
		const point = { x: 0.73, y: 0.32 };
		for (const sourceModel of [
			"equirectangular",
			"equidistant",
			"mei",
			"double-sphere",
		] as const) {
			const angles = trackingPointToPanoramaAngles(point);
			const displayed = trackingPointToDisplayPoint(point, {
				mode: "little-planet",
				fov: 90,
				distortion: 0,
				aspect: 16 / 9,
				pan: angles.pan,
				tilt: angles.tilt,
				roll: 0,
				sourceModel,
			});

			expect(displayed?.x).toBeCloseTo(0.5, 10);
			expect(displayed?.y).toBeCloseTo(0.5, 10);
		}
	});

	it("unwraps seam crossings onto the nearest continuous pan branch", () => {
		const before = trackingPointToPanoramaAngles({ x: 0.99, y: 0.5 });
		const after = trackingPointToPanoramaAngles({ x: 0.01, y: 0.5 });

		expect(before.pan).toBeCloseTo(-176.4, 10);
		expect(after.pan).toBeCloseTo(176.4, 10);
		expect(unwrapPanoramaPan(after.pan, before.pan)).toBeCloseTo(-183.6, 10);
	});
});
