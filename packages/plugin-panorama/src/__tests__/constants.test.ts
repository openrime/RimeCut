import { expect, test } from "bun:test";
import { outputCameraCoverage, sphereCameraMetrics } from "rimecut-wasm";
import { PANORAMA_PRESETS } from "../constants";
import { clampPanoramaProjection, readPanoramaFromParams } from "../scene";

test("authored horizontal FOV remains fixed across aspect and distortion", () => {
	for (const aspect of [9 / 16, 1, 16 / 9])
		for (const distortion of [0, 0.5, 1]) {
			expect(
				outputCameraCoverage({
					erp: false,
					avm: false,
					fov: 120,
					aspect,
					distortion,
				})[0],
			).toBeCloseTo(120, 10);
		}
});
test("AVM keeps its independent bowl camera", () => {
	const defaults = readPanoramaFromParams({
		params: { "panorama.mode": "avm" },
		isPanoramic: true,
	});
	expect(defaults).toEqual(PANORAMA_PRESETS.avm);
	expect(defaults).toMatchObject({ fov: 100, tilt: 30, avmDistance: 4 });
	const camera = { erp: false, avm: true, fov: 180, aspect: 1 };
	expect(outputCameraCoverage({ ...camera, distortion: 0 })[0]).toBe(170);
	expect(outputCameraCoverage({ ...camera, distortion: 1 })[0]).toBe(170);
});
test("scene boundary rejects invalid and legacy sphere parameters", () => {
	for (const params of [
		{ "panorama.fov": 120 },
		{ "panorama.correction": 0.5 },
		{ "panorama.fov": NaN, "panorama.distortion": 0.5 },
		{ "panorama.fov": 300, "panorama.distortion": 0 },
		{ "panorama.distortion": -0.1 },
		{ "panorama.distortion": "0.5" },
	])
		expect(() =>
			readPanoramaFromParams({ params, isPanoramic: true }),
		).toThrow();
});

test("four lens defaults reproduce measured DJI V/e at the calibration aspect", () => {
	for (const [preset, v, e, h] of [
		["little-planet", 138, 1, 311.3],
		["ultra-wide", 78, 0.5, 158.9],
		["wide", 60, 0.6, 142.4],
		["dewarp", 80, 0.2, 131.5],
	] as const) {
		const camera = PANORAMA_PRESETS[preset];
		expect(camera.distortion).toBe(e);
		expect(sphereCameraMetrics(camera.fov, e, 16 / 9)[0]).toBeCloseTo(v, 8);
		expect(Math.abs(camera.fov - h)).toBeLessThan(0.051);
	}
});

test("runtime projection clamping recovers single-channel FOV keyframes and >720° rotation without relaxing invalid types", () => {
	const recovered = readPanoramaFromParams({
		params: {
			"panorama.mode": "little-planet",
			"panorama.fov": 311.26221411633003,
			"panorama.distortion": 0,
			"panorama.pan": 1080,
			"panorama.tilt": -725,
			"panorama.roll": 720,
		},
		isPanoramic: true,
		allowOutOfDomainSphere: true,
	});
	expect(recovered?.fov).toBeCloseTo(311.26221411633003, 8);
	expect(recovered?.distortion).toBeGreaterThan(0.9);
	expect(recovered?.pan).toBe(1080);

	const clamped = clampPanoramaProjection({
		mode: "little-planet",
		fov: 375,
		distortion: 0,
	});
	expect(clamped.fov).toBe(359);
	expect(clamped.distortion).toBe(1);
	expect(() =>
		sphereCameraMetrics(clamped.fov, clamped.distortion, 16 / 9),
	).not.toThrow();

	// Invalid types, NaN, and out-of-bounds static parameters remain rejected.
	for (const bad of [
		{ "panorama.fov": NaN, "panorama.distortion": 0.5 },
		{ "panorama.fov": 360, "panorama.distortion": 1 },
		{ "panorama.fov": 120, "panorama.distortion": -0.1 },
	]) {
		expect(() =>
			readPanoramaFromParams({
				params: bad,
				isPanoramic: true,
				allowOutOfDomainSphere: true,
			}),
		).toThrow();
	}
});
