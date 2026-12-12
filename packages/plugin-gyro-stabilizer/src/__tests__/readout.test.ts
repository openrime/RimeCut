import { describe, expect, it } from "bun:test";
import type { StabilizerParams } from "@rimecut/gyro-engine-wasm";
import {
	buildSmoothParams,
	packFrameReadoutTime,
	smoothingFocalDenominator,
} from "@rimecut/gyro-engine-wasm";
import { gyroSyncDefaults } from "../detection";
import { STABILIZER_WGSL_SOURCE } from "../stabilizer-shader";
import { packStabilizerParams } from "@rimecut/gyro-engine-wasm";
import { buildParams, getStabilizerShaders } from "../runtime";

function readout(
	frameReadoutDirection: StabilizerParams["frameReadoutDirection"],
	rollingShutterEnabled = true,
): number {
	return packFrameReadoutTime({
		rollingShutterEnabled,
		frameReadoutTime: 12.5,
		frameReadoutDirection,
	} as StabilizerParams);
}

describe("rolling-shutter parameter packing", () => {
	it("uses Gyroflow's signed direction encoding and disables non-positive input", () => {
		expect(readout("top-to-bottom")).toBe(12.5);
		expect(readout("bottom-to-top")).toBe(-12.5);
		expect(readout("left-to-right")).toBe(10_012.5);
		expect(readout("right-to-left")).toBe(-10_012.5);
		expect(readout("top-to-bottom", false)).toBe(0);
		expect(
			packFrameReadoutTime({
				rollingShutterEnabled: true,
				frameReadoutTime: 0,
				frameReadoutDirection: "top-to-bottom",
			} as StabilizerParams),
		).toBe(0);
	});

	it("passes matrix count and lookup axis to the shader", () => {
		const frameData = new Float32Array(34);
		frameData[2] = 1920;
		frameData[3] = 1080;
		frameData[13] = 1;
		frameData[15] = 2;
		frameData[16] = 1;
		frameData[20] = 1;
		frameData[24] = 1;

		const packed = packStabilizerParams(frameData);
		expect(packed[24]).toBe(2);
		expect(packed[25]).toBe(1);
		expect(packed[26]).toBe(0);

		frameData[13] = 3;
		const fisheye = packStabilizerParams(frameData);
		expect(fisheye[25]).toBe(1);
		expect(fisheye[26]).toBe(1);
		expect(fisheye[27]).toBe(0);

		frameData[13] = 5;
		const offline = packStabilizerParams(frameData);
		expect(offline.slice(25, 28)).toEqual([1, 0, 1]);
	});
});

describe("flat gyro render contract", () => {
	it("registers the stabilizer shader for Worker-safe runtimes", () => {
		expect(getStabilizerShaders()).toEqual([
			{
				id: "gyro-undistort-stabilize",
				wgslSource: STABILIZER_WGSL_SOURCE,
				requiresStorage: true,
			},
		]);
	});

	it("packs distinct FOV and lens correction values into the render pass", () => {
		const frameData = new Float32Array(25);
		frameData[2] = 1920;
		frameData[3] = 1080;
		frameData[12] = 0.65;
		frameData[14] = 0.25;
		frameData[15] = 1;
		frameData[16] = 1;
		frameData[20] = 1;
		frameData[24] = 1;

		const packed = packStabilizerParams(frameData);
		expect(packed[17]).toBeCloseTo(0.25);
		expect(packed[18]).toBeCloseTo(0.65);
	});
});

describe("Gyroflow parity defaults", () => {
	it("uses the frame-rate IIR baseline and detected rolling shutter", () => {
		const params = buildParams(
			{},
			{
				width: 1920,
				height: 1080,
				fps: 30,
				duration: 10,
				gyro: {
					hasImu: true,
					frameReadoutTime: 11.8,
					frameReadoutDirection: "top-to-bottom",
				},
			},
		);

		expect(params.smoothingMethod).toBe(10);
		expect(params.smoothness).toBe(1);
		expect(params.smoothnessPitch).toBe(0.5);
		expect(params.rollingShutterEnabled).toBe(true);
		expect(params.frameReadoutTime).toBe(11.8);
		expect(Array.from(buildSmoothParams(params))).toEqual([1, 30, 0, 11.8]);
	});

	it("uses the panoramic frame IIR preset", () => {
		const params = buildParams(
			{},
			{
				width: 3840,
				height: 3840,
				fps: 30,
				duration: 10,
				panoramic: { sourceDevice: "insta360" },
				gyro: { hasImu: true },
			},
		);

		expect(params.fusionMethod).toBe(1);
		expect(params.smoothingMethod).toBe(10);
	});

	it("renders stored private methods with the offline baseline in the standalone edition", () => {
		for (const panoramic of [false, true]) {
			for (const id of ["default", "plain", "adaptivePano", "optimalPath"]) {
				const params = { "gyro.smoothingMethod": id };
				expect(
					buildParams(params, { panoramic, gyro: { hasImu: true } })
						.smoothingMethod,
				).toBe(10);
				expect(params["gyro.smoothingMethod"]).toBe(id);
			}
		}
	});

	it("uses Rust zero OSV sync defaults and rear-track selection", async () => {
		expect(await gyroSyncDefaults("DJI_001.OSV")).toEqual({
			defaultSyncOffsetMs: 0,
			syncVideoTrack: 1,
		});
		expect(await gyroSyncDefaults("clip.insv")).toEqual({
			defaultSyncOffsetMs: 0,
			syncVideoTrack: 0,
		});
	});

	it("uses projection model only to scale dual-lens smoothing FOV", () => {
		expect(smoothingFocalDenominator("mei", 2)).toBe(3);
		expect(smoothingFocalDenominator("double-sphere", 0.5)).toBe(1.5);
		expect(smoothingFocalDenominator("equidistant", 2)).toBe(1);
		expect(smoothingFocalDenominator("mei", 0)).toBe(1);
	});
});
