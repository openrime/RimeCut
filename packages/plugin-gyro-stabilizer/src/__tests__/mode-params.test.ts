import { afterEach, describe, expect, test } from "bun:test";
import type { GyroMethodCatalog } from "@rimecut/gyro-contract";
import { setActiveGyroMethodCatalog } from "../method-catalog";
import { buildStabilizationParams } from "../params";
import { buildParams, gyroParamFingerprint } from "../scene";

const catalog: GyroMethodCatalog = {
	modes: ["offline", "online", "semi-online"],
	fusion: [
		{
			id: "vqf",
			label: "fusion.vqf",
			wasmMethod: 2,
			modes: ["offline"],
			gravityAssist: false,
		},
		{
			id: "eskfV2",
			label: "fusion.eskf_v2",
			wasmMethod: 9,
			modes: ["online", "semi-online"],
			gravityAssist: true,
		},
	],
	smoothing: [
		{
			id: "default",
			label: "smoothing.default",
			wasmMethod: 1,
			modes: ["offline"],
			scope: "all",
		},
		{
			id: "adaptiveHorizonLock",
			label: "smoothing.adaptive_horizon_lock",
			wasmMethod: 8,
			modes: ["online", "semi-online"],
			scope: "all",
		},
	],
	defaults: {
		mode: "offline",
		fusion: "vqf",
		smoothing: "default",
		panoramaSmoothing: "default",
	},
};

afterEach(() => setActiveGyroMethodCatalog(null));

describe("provider-neutral gyro mode parameters", () => {
	test("publishes mode and causal persisted parameters when the provider supports them", () => {
		setActiveGyroMethodCatalog(catalog);
		const parameters = buildStabilizationParams();
		const keys = parameters.map(({ key }) => key);
		expect(keys).toContain("gyro.mode");
		expect(keys).toContain("gyro.onlineFusionMethod");
		expect(keys).toContain("gyro.onlineSmoothingMethod");
		expect(keys).toContain("gyro.liveviewLimitPitch");
	});

	test("maps causal persisted keys into one normalized runtime parameter object", () => {
		setActiveGyroMethodCatalog(catalog);
		const result = buildParams(
			{
				"gyro.mode": "semi-online",
				"gyro.fusionMethod": "vqf",
				"gyro.smoothingMethod": "default",
				"gyro.onlineFusionMethod": "eskfV2",
				"gyro.onlineSmoothingMethod": "adaptiveHorizonLock",
				"gyro.onlineGravityAssist": true,
				"gyro.onlineSmoothness": 0.25,
				"gyro.onlineHorizonLock": 80,
				"gyro.onlineHorizonRoll": 4,
				"gyro.onlineSyncOffset": 12,
				"gyro.liveviewLimitPitch": 6,
				"gyro.liveviewLimitYaw": 7,
				"gyro.liveviewLimitRoll": 8,
			},
			{
				width: 2880,
				height: 2880,
				fps: 30,
				duration: 10,
				panoramic: true,
				gyro: { hasImu: true },
			},
		);
		expect(result).toMatchObject({
			mode: "semi-online",
			fusionMethod: 9,
			smoothingMethod: 8,
			gravityAssist: true,
			smoothness: 0.25,
			horizonLock: 80,
			horizonRoll: 4,
			syncOffset: 12,
			liveviewLimitPitch: 6,
			liveviewLimitYaw: 7,
			liveviewLimitRoll: 8,
		});
	});

	test("invalidates render state when a causal parameter changes", () => {
		setActiveGyroMethodCatalog(catalog);
		const media = {
			width: 2880,
			height: 2880,
			fps: 30,
			duration: 10,
			panoramic: true,
			gyro: { hasImu: true },
		};
		const base = {
			"gyro.mode": "online",
			"gyro.onlineFusionMethod": "eskfV2",
			"gyro.onlineSmoothingMethod": "adaptiveHorizonLock",
		};
		expect(gyroParamFingerprint(base, media)).not.toBe(
			gyroParamFingerprint({ ...base, "gyro.liveviewLimitRoll": 8 }, media),
		);
	});

	test("invalidates offline render state when the sync clock drift changes", () => {
		setActiveGyroMethodCatalog(catalog);
		const media = { width: 1920, height: 1080, gyro: { hasImu: true } };
		const corrected = { "gyro.syncOffset": -8, "gyro.syncDriftPpm": 350 };
		expect(buildParams(corrected, media).syncDriftPpm).toBe(350);
		expect(gyroParamFingerprint(corrected, media)).not.toBe(
			gyroParamFingerprint({ "gyro.syncOffset": -8 }, media),
		);
	});

	test("uses provider-owned defaults for causal modes", () => {
		setActiveGyroMethodCatalog({
			...catalog,
			defaults: {
				...catalog.defaults,
				byMode: {
					online: {
						fusion: "eskfV2",
						smoothing: "adaptiveHorizonLock",
						panoramaSmoothing: "adaptiveHorizonLock",
					},
				},
			},
		});
		const definitions = buildStabilizationParams();
		expect(
			definitions.find(({ key }) => key === "gyro.onlineFusionMethod")?.default,
		).toBe("eskfV2");
		expect(
			definitions.find(({ key }) => key === "gyro.onlineSmoothingMethod")
				?.default,
		).toBe("adaptiveHorizonLock");
	});
});
