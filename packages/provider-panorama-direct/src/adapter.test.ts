import { initializePanoramaCameraGeometry } from "@rimecut/provider-panorama-direct";
import { describe, expect, test } from "bun:test";
import type { DualLensCalibration } from "@rimecut/media-telemetry";
import {
	DIRECT_PANORAMA_PROVIDER_ID,
	PANORAMA_DIRECT_SHADER_ID,
	directPanoramaStitchProvider,
	packDirectCalibration,
	packDirectParams,
	toDirectPanoramaCalibration,
} from "./index";
import {
	getCalibration,
	getPanoramaViewAdapter,
	PANORAMA_INTERMEDIATE_ERP_OUTPUT_TAP_ID,
} from "@rimecut/panorama-contract";

describe("direct panorama stitch provider adapter", () => {
	test("explicit online projection changes only the rear and retains the production basis", () => {
		const lens = {
			fx: 1000,
			fy: 1000,
			cx: 1000,
			cy: 1000,
			xi: 1,
			calibWidth: 2000,
			calibHeight: 2000,
			radialDistortion: [],
			tangentialDistortion: [],
		};
		const source: DualLensCalibration = {
			projectionModel: "mei",
			primary: lens,
			secondary: lens,
			secondaryToPrimaryQ: [1, 0, 0, 0],
		};
		const baseline = packDirectCalibration({
			model: "mei",
			value: getCalibration(undefined, source),
			source,
		});
		const candidate: DualLensCalibration = {
			...source,
			projectionRotations: {
				primary: [1, 0, 0, 0],
				secondary: [Math.sin(0.01), 0, Math.cos(0.01), 0],
			},
		};
		const packed = packDirectCalibration({
			model: "mei",
			value: getCalibration(undefined, candidate),
			source: candidate,
		});
		expect(packed.slice(0, 47)).toEqual(baseline.slice(0, 47));
		expect(packed.slice(47, 56)).not.toEqual(baseline.slice(47, 56));
		expect(packed.slice(56)).toEqual(baseline.slice(56));
	});

	test("advertises the direct stitch mode and reverse-DNS provider id", () => {
		expect(DIRECT_PANORAMA_PROVIDER_ID).toBe("org.rimecut.panorama-direct");
		expect(directPanoramaStitchProvider.id).toBe("org.rimecut.panorama-direct");
		expect(directPanoramaStitchProvider.stitchModes).toEqual(["direct"]);
	});

	test("rejects AVM distances and FOV outside the shared camera contract", () => {
		const desc = {
			mode: "avm" as const,
			fov: 100,
			distortion: 0,
			pan: 0,
			tilt: 30,
			roll: 0,
			avmDistance: 4,
		};
		for (const avmDistance of [1, 4, 8]) {
			expect(() =>
				packDirectParams({ desc: { ...desc, avmDistance } }),
			).not.toThrow();
		}
		for (const avmDistance of [
			0.99,
			8.01,
			Number.NaN,
			Number.POSITIVE_INFINITY,
		]) {
			expect(() =>
				packDirectParams({ desc: { ...desc, avmDistance } }),
			).toThrow();
		}
		expect(() =>
			packDirectParams({ desc: { ...desc, fov: 180 } }),
		).not.toThrow();
		expect(() => packDirectParams({ desc: { ...desc, fov: 181 } })).toThrow();
	});

	test("registerShaders exposes the direct WGSL with every legacy binding declared", () => {
		const shaders = directPanoramaStitchProvider.registerShaders();
		expect(shaders).toHaveLength(1);
		expect(shaders[0].id).toBe(PANORAMA_DIRECT_SHADER_ID);
		expect(shaders[0].withSecondary).toBe(true);
		expect(shaders[0].requiresStorage).toBe(true);
	});

	test("uses the DJI dual-fisheye preset when embedded calibration is absent", () => {
		const calibration = directPanoramaStitchProvider.createCalibration({
			sourceDevice: "dji",
		});

		expect(calibration.kind).toBe("equidistant");
		expect(calibration.packed).toEqual(
			packDirectCalibration({
				model: "equidistant",
				value: getCalibration("dji"),
			}),
		);
	});

	test("keeps DJI absolute poses out of the track-local fisheye projection", () => {
		const packed = packDirectCalibration({
			model: "equidistant",
			sourceDevice: "dji",
			value: {
				...getCalibration("dji"),
				frontWorldToCameraQ: [Math.SQRT1_2, 0, Math.SQRT1_2, 0],
				rearWorldToCameraQ: [1, 0, 0, 0],
			},
		});

		expect(packed.slice(38, 47)).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
		expect(packed.slice(47, 56)).toEqual([-1, 0, 0, 0, 1, 0, 0, 0, -1]);
	});

	test("INSV mounting residuals keep the rear lens facing the opposite hemisphere", () => {
		const halfAngle = 0.01;
		const packed = packDirectCalibration({
			model: "mei",
			sourceDevice: "insta360",
			value: {
				...getCalibration("insta360"),
				projectionModel: "mei",
				rearRotation: [Math.cos(halfAngle), 0, Math.sin(halfAngle), 0],
				frontWorldToCameraQ: [1, 0, 0, 0],
				rearWorldToCameraQ: [1, 0, 0, 0],
			},
		});
		// Optical +Z must point into opposing hemispheres; otherwise the
		// two lenses overlap and leave the back half of the panorama black.
		expect(packed[38 + 8]).toBeCloseTo(1, 12);
		expect(packed[47 + 8]).toBeCloseTo(-Math.cos(2 * halfAngle), 12);
		expect(packed[47 + 6]).toBeCloseTo(-Math.sin(2 * halfAngle), 12);
	});

	test("keeps MEI on the relative-rotation projection path when absolute extrinsics are absent", () => {
		const calibration = packDirectCalibration({
			model: "mei",
			value: {
				...getCalibration("dji"),
				projectionModel: "mei",
				rearRotation: [1, 0, 0, 0],
			},
		});

		expect(calibration.slice(38, 47)).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
		expect(calibration.slice(47, 56)).toEqual([-1, 0, 0, 0, 1, 0, 0, 0, -1]);
	});

	test("keeps MEI on the relative path when absolute extrinsics are incomplete", () => {
		const calibration = packDirectCalibration({
			model: "mei",
			value: {
				...getCalibration("dji"),
				projectionModel: "mei",
				rearRotation: [1, 0, 0, 0],
				frontWorldToCameraQ: [Math.SQRT1_2, 0, Math.SQRT1_2, 0],
			},
		});

		expect(calibration.slice(38, 47)).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
		expect(calibration.slice(47, 56)).toEqual([-1, 0, 0, 0, 1, 0, 0, 0, -1]);
	});

	test("keeps the legacy relative-rotation fallback for MEI", () => {
		const calibration = packDirectCalibration({
			model: "mei",
			value: {
				...getCalibration("dji"),
				projectionModel: "mei",
				rearRotation: [1, 0, 0, 0],
			},
		});

		expect(calibration.slice(38, 47)).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
		expect(calibration.slice(47, 56)).toEqual([-1, 0, 0, 0, 1, 0, 0, 0, -1]);
	});
	test("keeps pre-stitched media without a source device equirectangular", () => {
		const calibration = directPanoramaStitchProvider.createCalibration({});

		expect(calibration.kind).toBe("equirectangular");
		expect(calibration.packed).toEqual(
			packDirectCalibration({ model: "equirectangular" }),
		);
	});

	test("buildRenderFrame branches an ERP capture before viewport projection", () => {
		const calibration = toDirectPanoramaCalibration({
			model: "equidistant",
			value: getCalibration("dji"),
		});
		const result = directPanoramaStitchProvider.buildRenderFrame({
			instanceKey: "clip-1",
			localTime: 1,
			elementLocalTime: 1,
			sourceTextureId: "front",
			sourcePtsUs: 1_000_000,
			sourceWidth: 1920,
			sourceHeight: 1920,
			outputWidth: 1920,
			outputHeight: 1920,
			auxTextureId: "rear",
			auxTextureWidth: 1920,
			auxTextureHeight: 1920,
			projection: {
				mode: "little-planet",
				fov: 90,
				distortion: 0,
				pan: 15,
				tilt: -5,
				roll: 2,
			},
			requestedStitchMode: "direct",
			calibration,
			needsStitch: true,
			hasSecondaryFrame: true,
			outputTapRequested: true,
			debugStitchOnly: false,
		});

		expect(result.passes).toHaveLength(2);
		expect(result.passes[0]).toMatchObject({
			captureId: PANORAMA_INTERMEDIATE_ERP_OUTPUT_TAP_ID,
			captureOnly: true,
		});
		expect(result.passes[0].packedParams[5]).toBe(4);
		expect(result.passes[1].captureId).toBeUndefined();
		expect(result.passes[1].packedParams[5]).toBe(0);
	});

	test("ERP presentation also refreshes the intermediate output tap", () => {
		const calibration = toDirectPanoramaCalibration({
			model: "equidistant",
			value: getCalibration("dji"),
		});
		const result = directPanoramaStitchProvider.buildRenderFrame({
			instanceKey: "clip-erp",
			localTime: 1,
			elementLocalTime: 1,
			sourceTextureId: "front",
			sourcePtsUs: 1_000_000,
			sourceWidth: 1920,
			sourceHeight: 1920,
			outputWidth: 1920,
			outputHeight: 1920,
			auxTextureId: "rear",
			auxTextureWidth: 1920,
			auxTextureHeight: 1920,
			projection: {
				mode: "erp",
				fov: 360,
				distortion: 0,
				pan: 0,
				tilt: 0,
				roll: 0,
			},
			requestedStitchMode: "direct",
			calibration,
			needsStitch: true,
			hasSecondaryFrame: true,
			outputTapRequested: true,
			debugStitchOnly: false,
		});

		expect(result.passes).toHaveLength(1);
		expect(result.passes[0].captureId).toBe(
			PANORAMA_INTERMEDIATE_ERP_OUTPUT_TAP_ID,
		);
		expect(result.passes[0].captureOnly).toBeUndefined();
	});

	test("rolling-shutter corrections pack into the dense param layout", () => {
		const calibration = toDirectPanoramaCalibration({
			model: "equirectangular",
		});
		const corrections = new Array(8).fill(0);
		const passes = directPanoramaStitchProvider.buildStitchPasses(
			{
				mode: "little-planet",
				fov: 90,
				distortion: 0,
				pan: 0,
				tilt: 0,
				roll: 0,
				rollingShutterCorrections: corrections,
				rollingShutterAxis: 0,
				rollingShutterOffset: calibration.packed.length,
			},
			calibration,
		);
		expect(passes[0].packedParams).toHaveLength(20);
		expect(passes[0].packedParams[7]).toBe(0);
		expect(passes[0].packedParams.slice(12, 16)).toEqual([
			calibration.packed.length,
			0,
			1,
			2,
		]);
	});

	test("packDirectCalibration packs view adapter preView and panDirection consistently", () => {
		const eqdtPacked = packDirectCalibration({
			model: "equidistant",
			value: getCalibration("dji"),
		});
		const eqdtAdapter = getPanoramaViewAdapter("equidistant");
		expect(eqdtPacked.slice(56, 65)).toEqual([...eqdtAdapter.preView]);
		expect(eqdtPacked[101]).toBe(eqdtAdapter.panDirection);

		const erpPacked = packDirectCalibration({
			model: "equirectangular",
		});
		const erpAdapter = getPanoramaViewAdapter("equirectangular");
		expect(erpPacked.slice(56, 65)).toEqual([...erpAdapter.preView]);
		expect(erpPacked[101]).toBe(erpAdapter.panDirection);
	});
});

await initializePanoramaCameraGeometry();
