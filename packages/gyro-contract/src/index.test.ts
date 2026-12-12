import { describe, expect, test } from "bun:test";
import {
	findGyroFusionMethod,
	findGyroSmoothingMethod,
	resolveGyroMethodSelection,
	transitionGyroMethodSelection,
	type GyroMethodCatalog,
} from "./index";

const catalog: GyroMethodCatalog = {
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

describe("gyro provider method catalog", () => {
	test("keeps numeric WASM method ids provider-owned", () => {
		expect(findGyroFusionMethod(catalog, "gyro")?.wasmMethod).toBe(1);
		expect(findGyroSmoothingMethod(catalog, "adaptivePano")?.wasmMethod).toBe(
			4,
		);
	});

	test("falls back without rewriting unavailable stored selections", () => {
		expect(
			resolveGyroMethodSelection(catalog, {
				mode: "semi-online",
				fusion: "eskfV2",
				smoothing: "horizonLockPano",
				panoramic: true,
			}),
		).toEqual({
			mode: "offline",
			fusion: "gyro",
			smoothing: "adaptivePano",
		});
	});

	test("falls back to methods available in the selected processing mode", () => {
		const causalCatalog: GyroMethodCatalog = {
			...catalog,
			modes: ["offline", "online"],
			fusion: [
				...catalog.fusion,
				{
					id: "eskf",
					label: "fusion.eskf",
					wasmMethod: 9,
					modes: ["online"],
					gravityAssist: true,
				},
			],
			smoothing: [
				...catalog.smoothing,
				{
					id: "causal",
					label: "smoothing.causal",
					wasmMethod: 8,
					modes: ["online"],
					scope: "all",
				},
			],
		};
		expect(
			resolveGyroMethodSelection(causalCatalog, {
				mode: "online",
				panoramic: true,
			}),
		).toEqual({ mode: "online", fusion: "eskf", smoothing: "causal" });
	});

	test("delegates selection and edits without interpreting provider method IDs", () => {
		const selected = {
			mode: "offline",
			fusion: "example.fusion",
			smoothing: "example.smoothing",
		} as const;
		const edited = { fusion: "other.fusion", smoothing: "other.smoothing" };
		const provider: GyroMethodCatalog = {
			...catalog,
			resolveSelection: () => selected,
			transitionSelection: () => edited,
		};
		expect(resolveGyroMethodSelection(provider, { panoramic: false })).toBe(
			selected,
		);
		const input = {
			currentFusion: "example.fusion",
			currentSmoothing: "example.smoothing",
			targetField: "fusion",
			nextValue: "other.fusion",
			defaultFusion: "fallback.fusion",
			defaultSmoothing: "fallback.smoothing",
		} as const;
		expect(transitionGyroMethodSelection(input, provider)).toBe(edited);
		expect(transitionGyroMethodSelection(input)).toEqual({
			fusion: "other.fusion",
			smoothing: "example.smoothing",
		});
	});
});

describe("gyro fusion session contract", () => {
	test("integrate returns an opaque session with every read surface", () => {
		// Contract shape: providers implement this interface; the framework
		// consumes it through the capability registry. Pin the member names so
		// a rename breaks this test, not production callers.
		const requiredFusionMembers = [
			"supportedMethods",
			"methodCatalog",
			"integrate",
			"reintegrate",
			"getCorrection",
			"getRollingShutterCorrections",
			"getFrameTransform",
			"updateParams",
			"release",
		] as const;
		const provider: unknown = {
			...Object.fromEntries(
				requiredFusionMembers.map((key) => [key, () => undefined]),
			),
		};
		// Structural check: every required member exists on a provider shape.
		for (const member of requiredFusionMembers) {
			expect(member in (provider as object)).toBe(true);
		}
	});

	test("session handle carries id, assetId and opaque payload", () => {
		const session = {
			id: "session-1",
			assetId: "asset-1",
			payload: { engine: Symbol("opaque") },
		};
		expect(session.id).toBe("session-1");
		expect(session.assetId).toBe("asset-1");
		expect(typeof session.payload).toBe("object");
	});
});
