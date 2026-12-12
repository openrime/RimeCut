import { afterEach, expect, test } from "bun:test";
import { getPanoramaOutputDirection } from "../output-direction";
import {
	clearStitchProviderEntries,
	setStitchProviderEntries,
} from "../stitch-providers";
import { directPanoramaStitchProvider } from "@rimecut/provider-panorama-direct";
import type { StabilizerService } from "@rimecut/api";

const q: [number, number, number, number] = [Math.SQRT1_2, Math.SQRT1_2, 0, 0];
const service: StabilizerService = {
	prepare: async () => {},
	getSourceOrientation: () => q,
	getCorrection: () => [1, 0, 0, 0],
	getRollingShutterCorrections: () => undefined,
};
const asset = {
	id: "output-view-test",
	name: "erp.mp4",
	width: 640,
	height: 320,
};
afterEach(() => clearStitchProviderEntries());

test("ERP uses full coverage and final view follows pan in the gyro reference", () => {
	setStitchProviderEntries([
		{ provider: directPanoramaStitchProvider, runtime: null },
	]);
	const params = {
		"panorama.mode": "erp",
		"panorama.pan": 0,
		"panorama.tilt": 0,
		"panorama.roll": 0,
	};
	const initial = getPanoramaOutputDirection({
		params,
		mediaAsset: asset,
		aspect: 16 / 9,
		sourceTimeUs: 57_300_000,
		stabilizer: service,
	});
	if (!initial) throw new Error("Missing final view");
	expect(initial.fovDeg).toBe(360);
	expect(initial.headingRad).toBeCloseTo(Math.PI);
	const turned = getPanoramaOutputDirection({
		params: { ...params, "panorama.pan": 90 },
		mediaAsset: asset,
		aspect: 16 / 9,
		sourceTimeUs: 57_300_000,
		stabilizer: service,
	});
	if (!turned) throw new Error("Missing panned view");
	expect(turned.headingRad).toBeCloseTo(-Math.PI / 2);
	expect(turned.originHeadingRad).toBeCloseTo(initial.originHeadingRad ?? 0);
});

test("stabilization changes output forward, while vertical output has no horizontal heading", () => {
	setStitchProviderEntries([
		{ provider: directPanoramaStitchProvider, runtime: null },
	]);
	const input = {
		params: {
			"panorama.mode": "little-planet",
			"panorama.fov": 160,
			"panorama.distortion": 0.6,
			"gyro.enabled": true,
		},
		mediaAsset: asset,
		aspect: 16 / 9,
		sourceTimeUs: 0,
		stabilizer: { ...service, getCorrection: () => q },
	};
	const view = getPanoramaOutputDirection(input);
	expect(view?.headingRad).toBeNull();
	expect(view?.fovDeg).toBeCloseTo(160, 10);
});

test("a gyro-enabled view without a correction is unavailable", () => {
	setStitchProviderEntries([
		{ provider: directPanoramaStitchProvider, runtime: null },
	]);
	const view = getPanoramaOutputDirection({
		params: { "panorama.mode": "erp", "gyro.enabled": true },
		mediaAsset: asset,
		aspect: 16 / 9,
		sourceTimeUs: 0,
		stabilizer: { ...service, getCorrection: () => undefined },
	});
	expect(view).toBeNull();
});
