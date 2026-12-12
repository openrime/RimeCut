import { expect, test } from "bun:test";
import { needsPanoramaCameraMigration } from "../panorama-camera";

test("finds legacy and sparse animated camera records before opening a local checkpoint", () => {
	for (const candidate of [
		{ params: { "panorama.correction": 0.5 } },
		{ animations: { "params.panorama.correction": { keys: [] } } },
		{ movements: [{ channels: { "panorama.correction": [] } }] },
		{
			params: { "panorama.fov": 100 },
			animations: { "panorama.distortion": { keys: [] } },
		},
		{ params: { "panorama.projectionVersion": 3 } },
	]) {
		expect(
			needsPanoramaCameraMigration([
				{ tracks: { main: { elements: [candidate] } } },
			]),
		).toBe(true);
	}
	expect(
		needsPanoramaCameraMigration({ params: { "panorama.fov": 120 } }),
	).toBe(false);
	expect(
		needsPanoramaCameraMigration({
			params: { "panorama.fov": 100, "panorama.distortion": 0.5 },
		}),
	).toBe(false);
});
