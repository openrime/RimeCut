import { afterEach, describe, expect, test } from "bun:test";
import {
	getPanoramaViewAdapter,
	PANORAMA_OUTPUT_CAMERA_CONTRACT,
	type PanoramaCalibration,
	type PanoramaCalibrationInput,
	type PanoramaStitchProvider,
} from "@rimecut/panorama-contract";
import { directPanoramaStitchProvider } from "@rimecut/provider-panorama-direct";
import {
	clearStitchProviderEntries,
	setStitchProviderEntries,
} from "../stitch-providers";
import { resolvePanoramaViewAdapter } from "../runtime";

describe("panorama view adapter", () => {
	afterEach(() => {
		clearStitchProviderEntries();
	});

	test("getPanoramaViewAdapter returns immutable row-major view transforms", () => {
		const mei = getPanoramaViewAdapter("mei");
		expect(mei.panDirection).toBe(1);
		expect(mei.preView).toEqual([-1, 0, 0, 0, 1, 0, 0, 0, 1]);
		expect(Object.isFrozen(mei)).toBe(true);
		expect(Object.isFrozen(mei.preView)).toBe(true);

		const eqdt = getPanoramaViewAdapter("equidistant");
		expect(eqdt.panDirection).toBe(1);
		expect(eqdt.preView).toEqual([-1, 0, 0, 0, 1, 0, 0, 0, 1]);

		const ds = getPanoramaViewAdapter("double-sphere");
		expect(ds.panDirection).toBe(-1);
		expect(ds.preView).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
		expect(Object.isFrozen(ds)).toBe(true);

		const erp = getPanoramaViewAdapter("equirectangular");
		expect(erp.panDirection).toBe(1);
		expect(erp.preView).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
		expect(Object.isFrozen(erp)).toBe(true);
	});

	test("resolvePanoramaViewAdapter returns null when asset or provider is unavailable", () => {
		expect(resolvePanoramaViewAdapter(null)).toBeNull();
		expect(resolvePanoramaViewAdapter(undefined)).toBeNull();
		expect(resolvePanoramaViewAdapter({ name: "plain.mp4" })).toBeNull();

		clearStitchProviderEntries();
		const panoramicAsset = {
			width: 3840,
			height: 1920,
			name: "pano.mp4",
		};
		expect(resolvePanoramaViewAdapter(panoramicAsset)).toBeNull();
	});

	test("resolvePanoramaViewAdapter operates through generic active provider contract", () => {
		let receivedInput: PanoramaCalibrationInput | null = null;
		const mockProvider: PanoramaStitchProvider = {
			id: "mock-provider",
			label: "Mock",
			stitchModes: ["direct"],
			outputCameraContract: PANORAMA_OUTPUT_CAMERA_CONTRACT,
			createCalibration(input: PanoramaCalibrationInput): PanoramaCalibration {
				receivedInput = input;
				return {
					kind: "double-sphere",
					packed: [],
				};
			},
			registerShaders: () => [],
			buildStitchPasses: () => [],
			buildRenderFrame: () => ({ passes: [] }),
		};

		setStitchProviderEntries([{ provider: mockProvider, runtime: null }]);

		const dummyCalib = {
			projectionModel: "double-sphere" as const,
			calibWidth: 1000,
			calibHeight: 1000,
			primary: {
				calibWidth: 1000,
				calibHeight: 1000,
				fx: 500,
				fy: 500,
				cx: 500,
				cy: 500,
				xi: 0.1,
				radialDistortion: [0, 0, 0, 0, 0],
				tangentialDistortion: [0, 0],
			},
			secondary: {
				calibWidth: 1000,
				calibHeight: 1000,
				fx: 500,
				fy: 500,
				cx: 500,
				cy: 500,
				xi: 0.1,
				radialDistortion: [0, 0, 0, 0, 0],
				tangentialDistortion: [0, 0],
			},
		};

		const asset = {
			panoramic: {
				projection: "fisheye",
				needsStitching: true,
				sourceDevice: "custom-cam",
			},
			gyro: {
				dualLensCalibration: dummyCalib,
			},
		};

		const adapter = resolvePanoramaViewAdapter(asset);
		expect(adapter).not.toBeNull();
		expect(adapter?.panDirection).toBe(-1);
		expect(adapter?.preView).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
		expect(receivedInput).toEqual({
			sourceDevice: "custom-cam",
			dualLens: dummyCalib,
		});
	});

	test("resolvePanoramaViewAdapter integrates with direct stitch provider", () => {
		setStitchProviderEntries([
			{ provider: directPanoramaStitchProvider, runtime: null },
		]);

		const erpAsset = {
			width: 3840,
			height: 1920,
			name: "equirectangular.mp4",
		};
		const erpAdapter = resolvePanoramaViewAdapter(erpAsset);
		expect(erpAdapter).toEqual({
			panDirection: 1,
			preView: [1, 0, 0, 0, 1, 0, 0, 0, 1],
		});

		const fisheyeAsset = {
			panoramic: {
				projection: "fisheye",
				needsStitching: true,
				sourceDevice: "dji",
			},
		};
		const fisheyeAdapter = resolvePanoramaViewAdapter(fisheyeAsset);
		expect(fisheyeAdapter).toEqual({
			panDirection: 1,
			preView: [-1, 0, 0, 0, 1, 0, 0, 0, 1],
		});
	});
});
