import { describe, expect, test } from "bun:test";
import type { GyroMethodCatalog } from "@rimecut/gyro-contract";
import {
	getAvailableGyroFusionMethods,
	getAvailableGyroModes,
	getAvailableGyroSmoothingMethods,
	resolveAvailableGyroSelection,
	setActiveGyroMethodCatalog,
} from "../method-catalog";
import { createGyroStabilizerSkill } from "../skill";
import { buildParams } from "../scene";
import { buildStabilizationParams } from "../params";

const publicCatalog: GyroMethodCatalog = {
	modes: ["offline"],
	fusion: [
		{
			id: "gyro",
			label: "fusion.gyro",
			wasmMethod: 1,
			modes: ["offline"],
			gravityAssist: false,
		},
	],
	smoothing: [
		{
			id: "plain",
			label: "smoothing.plain",
			wasmMethod: 0,
			modes: ["offline"],
			scope: "all",
		},
		{
			id: "default",
			label: "smoothing.default",
			wasmMethod: 1,
			modes: ["offline"],
			scope: "all",
		},
		{
			id: "adaptivePano",
			label: "smoothing.adaptive_pano",
			wasmMethod: 4,
			modes: ["offline"],
			scope: "panorama",
		},
	],
	defaults: {
		mode: "offline",
		fusion: "gyro",
		smoothing: "default",
		panoramaSmoothing: "adaptivePano",
	},
};

describe("active gyro provider method catalog", () => {
	test("fixed-view rendering always uses the constrained solver even for a legacy draft", () => {
		setActiveGyroMethodCatalog({
			...publicCatalog,
			smoothing: publicCatalog.smoothing.map((m) =>
				m.id === "default" ? { ...m, fixedViewMethod: "plain" } : m,
			),
		});
		try {
			const asset = {
				width: 960,
				height: 720,
				gyro: {
					hasImu: true,
					lensProfile: { cameraMatrix: [320, 320, 480, 360] },
				},
			};
			const settings = {
				"gyro.smoothingMethod": "default",
				"gyro.fixedView": true,
				"gyro.fov": 0.83,
			};
			expect(buildParams(settings, asset)).toMatchObject({
				smoothingMethod: 0,
				fixedView: true,
				lensCorrectionAmount: 0,
				fov: 0.83,
			});
			expect(
				buildParams({ ...settings, "gyro.lensCorrectionAmount": 0.53 }, asset)
					.lensCorrectionAmount,
			).toBe(0.53);
			expect(
				buildParams({ ...settings, "gyro.fixedViewPreview": true }, asset),
			).toMatchObject({ smoothingMethod: 0, fixedView: true });
			expect(
				buildParams(settings, { ...asset, panoramic: true }).fixedView,
			).toBe(false);
			expect(
				buildParams(settings, { ...asset, gyro: { hasImu: true } }).fixedView,
			).toBe(false);
		} finally {
			setActiveGyroMethodCatalog(null);
		}
	});

	test("drives Public UI options from the selected provider", () => {
		setActiveGyroMethodCatalog(publicCatalog);
		expect(getAvailableGyroModes()).toEqual(["offline"]);
		expect(
			getAvailableGyroFusionMethods("offline").map(({ id }) => id),
		).toEqual(["gyro"]);
		expect(
			getAvailableGyroSmoothingMethods("offline", true).map(({ id }) => id),
		).toEqual(["plain", "default", "adaptivePano"]);
	});

	test("uses provider asset policy and keeps baseline motion gating", () => {
		setActiveGyroMethodCatalog(publicCatalog);
		expect(getAvailableGyroModes({})).toEqual([]);
		expect(getAvailableGyroModes({ gyro: { hasQuaternions: true } })).toEqual([
			"offline",
		]);
		expect(
			getAvailableGyroModes({ gyro: { hasCurrentOrientations: true } }),
		).toEqual(["offline"]);
		expect(
			getAvailableGyroModes({ gyro: { hasStabilizationTargets: true } }),
		).toEqual([]);
		const asset = { customSource: "provider-owned" };
		let received: unknown;
		setActiveGyroMethodCatalog({
			...publicCatalog,
			resolveForAsset(value) {
				received = value;
				return {
					...publicCatalog,
					modes: ["online"],
					fusion: [],
					smoothing: [],
				};
			},
		});
		expect(getAvailableGyroModes(asset)).toEqual(["online"]);
		expect(getAvailableGyroFusionMethods("online", asset)).toEqual([]);
		expect(getAvailableGyroSmoothingMethods("online", false, asset)).toEqual(
			[],
		);
		expect(received).toBe(asset);
	});

	test("keeps unavailable stored values while resolving Public runtime fallbacks", () => {
		setActiveGyroMethodCatalog(publicCatalog);
		const stored = {
			mode: "semi-online",
			fusion: "eskfV2",
			smoothing: "horizonLockPano",
		};
		expect(
			resolveAvailableGyroSelection({ ...stored, panoramic: true }),
		).toEqual({
			mode: "offline",
			fusion: "gyro",
			smoothing: "adaptivePano",
		});
		expect(stored).toEqual({
			mode: "semi-online",
			fusion: "eskfV2",
			smoothing: "horizonLockPano",
		});
	});

	test("limits the Public AI tool schema to provider-advertised methods", () => {
		setActiveGyroMethodCatalog(publicCatalog);
		const tool = createGyroStabilizerSkill().toolFactories?.find(
			(factory) => factory.name === "set_stabilization",
		);
		expect(tool?.parameters.properties?.fusionMethod.enum).toEqual(["gyro"]);
		expect(tool?.parameters.properties?.smoothingMethod.enum).toEqual([
			"plain",
			"default",
			"adaptivePano",
		]);
	});

	test("limits Public clip parameter options to the provider catalog", () => {
		setActiveGyroMethodCatalog(publicCatalog);
		const parameters = buildStabilizationParams();
		const fusion = parameters.find(({ key }) => key === "gyro.fusionMethod");
		const smoothing = parameters.find(
			({ key }) => key === "gyro.smoothingMethod",
		);
		expect(fusion?.options?.map(({ value }) => value)).toEqual(["gyro"]);
		expect(smoothing?.options?.map(({ value }) => value)).toEqual([
			"plain",
			"default",
			"adaptivePano",
		]);
	});

	test("applies the provider method edit atomically", async () => {
		const pair = { fusion: "example.fusion", smoothing: "example.smoothing" };
		setActiveGyroMethodCatalog({
			...publicCatalog,
			transitionSelection: () => pair,
		});
		const setter = createGyroStabilizerSkill().toolFactories?.find(
			(factory) => factory.name === "set_stabilization",
		);
		if (!setter) throw new Error("Missing stabilization setter");
		let writes = 0;
		let saved: Record<string, unknown> = {};
		const host = {
			resolveElement: () => ({
				track: { id: "track" },
				element: { id: "clip", params: {} },
			}),
			getMediaAsset: () => ({ id: "asset", gyro: { hasImu: true } }),
			updateElements: async ({
				updates,
			}: {
				updates: Array<{ patch: { params: Record<string, unknown> } }>;
			}) => {
				writes++;
				saved = updates[0].patch.params;
			},
		};
		const result = await setter.execute(
			{ elementId: "clip", fusionMethod: pair.fusion },
			host as unknown as Parameters<typeof setter.execute>[1],
		);
		expect(result.success).toBe(true);
		expect(writes).toBe(1);
		expect(saved["gyro.fusionMethod"]).toBe(pair.fusion);
		expect(saved["gyro.smoothingMethod"]).toBe(pair.smoothing);
	});
});
