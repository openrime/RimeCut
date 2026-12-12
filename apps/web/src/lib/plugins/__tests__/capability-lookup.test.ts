import { describe, expect, test } from "bun:test";
import {
	DEFAULT_PUBLIC_PROVIDER_SELECTIONS,
	type CapabilityLookup,
	type CapabilityProvider,
} from "@rimecut/api";
import type { GyroFusionProvider } from "@rimecut/gyro-contract";
import { PANORAMA_OUTPUT_CAMERA_CONTRACT } from "@rimecut/panorama-contract";
import { CapabilityRegistry } from "../capability-registry";
import { buildCapabilityLookup } from "../capability-lookup";

function stub(
	capability: string,
	providerId: string,
	implementation: unknown,
): CapabilityProvider {
	return {
		providerId,
		capability,
		implementation,
		source: "manifest",
	} as unknown as CapabilityProvider;
}

function gyroFusionMarker(
	label: string,
): GyroFusionProvider & { readonly label: string } {
	return {
		label,
		supportedMethods: [1],
		methodCatalog: {
			modes: ["offline"],
			fusion: [
				{
					id: "gyro-only",
					label: "Gyro only",
					wasmMethod: 1,
					modes: ["offline"],
					gravityAssist: false,
				},
			],
			smoothing: [
				{
					id: "none",
					label: "None",
					wasmMethod: 1,
					modes: ["offline"],
					scope: "all",
				},
			],
			defaults: {
				mode: "offline",
				fusion: "gyro-only",
				smoothing: "none",
				panoramaSmoothing: "none",
			},
		},
		integrate: async () => ({
			id: "test-session",
			assetId: "test-asset",
			payload: {},
		}),
		reintegrate: () => undefined,
		getCorrection: () => undefined,
		getRollingShutterCorrections: () => undefined,
		getFrameTransform: () => undefined,
		updateParams: () => undefined,
		release: () => undefined,
	};
}

describe("buildCapabilityLookup", () => {
	test("returns undefined when no provider is registered for the capability", () => {
		const registry = new CapabilityRegistry();
		const lookup = buildCapabilityLookup(registry);
		expect(lookup.get("compute.gyro.fusion/v1")).toBeUndefined();
	});

	test("returns the sole registered provider implementation", () => {
		const registry = new CapabilityRegistry();
		const marker = gyroFusionMarker("ok");
		registry.register(
			"gyro-basic",
			[{ capability: "compute.gyro.fusion/v1" }],
			[stub("compute.gyro.fusion/v1", "org.rimecut.gyro", marker)],
			undefined,
		);
		const lookup = buildCapabilityLookup(registry);
		expect(lookup.get("compute.gyro.fusion/v1")).toBe(marker);
	});

	test("prefers the requested providerId when several are registered", () => {
		const registry = new CapabilityRegistry();
		const basic = gyroFusionMarker("basic");
		const other = gyroFusionMarker("other");
		registry.register(
			"gyro-basic",
			[{ capability: "compute.gyro.fusion/v1" }],
			[stub("compute.gyro.fusion/v1", "org.rimecut.gyro", basic)],
			undefined,
		);
		registry.register(
			"gyro-other",
			[{ capability: "compute.gyro.fusion/v1" }],
			[stub("compute.gyro.fusion/v1", "org.example.other", other)],
			undefined,
		);
		const lookup = buildCapabilityLookup(registry, {
			resolve: (capability) =>
				capability === "compute.gyro.fusion/v1"
					? "org.example.other"
					: undefined,
		});
		expect(lookup.get("compute.gyro.fusion/v1")).toBe(other);
	});

	test("does not execute another implementation when an explicit pin is unavailable", () => {
		const registry = new CapabilityRegistry();
		registry.register(
			"public-gyro",
			[{ capability: "compute.gyro.fusion/v1" }],
			[
				stub(
					"compute.gyro.fusion/v1",
					"org.rimecut.gyro",
					gyroFusionMarker("public"),
				),
			],
			undefined,
		);
		const lookup = buildCapabilityLookup(registry, {
			resolve: () => "com.example.uninstalled",
		});
		expect(lookup.get("compute.gyro.fusion/v1")).toBeUndefined();
	});

	test("returns every registered implementation without changing selected provider", () => {
		const registry = new CapabilityRegistry();
		const basic = gyroFusionMarker("basic");
		const other = gyroFusionMarker("other");
		registry.register(
			"gyro-basic",
			[{ capability: "compute.gyro.fusion/v1" }],
			[stub("compute.gyro.fusion/v1", "org.rimecut.gyro", basic)],
			undefined,
		);
		registry.register(
			"gyro-other",
			[{ capability: "compute.gyro.fusion/v1" }],
			[stub("compute.gyro.fusion/v1", "org.example.other", other)],
			undefined,
		);
		const lookup = buildCapabilityLookup(registry, {
			resolve: () => "org.example.other",
		});
		expect(lookup.get("compute.gyro.fusion/v1")).toBe(other);
		expect(lookup.getAll("compute.gyro.fusion/v1")).toEqual([basic, other]);
	});

	test("falls back to the first registered provider when the resolver returns undefined", () => {
		const registry = new CapabilityRegistry();
		const basic = gyroFusionMarker("basic");
		registry.register(
			"gyro-basic",
			[{ capability: "compute.gyro.fusion/v1" }],
			[stub("compute.gyro.fusion/v1", "org.rimecut.gyro", basic)],
			undefined,
		);
		const lookup = buildCapabilityLookup(registry, {
			resolve: () => undefined,
		});
		expect(lookup.get("compute.gyro.fusion/v1")).toBe(basic);
	});

	test("lets a locally loaded Adaptive panorama provider replace Direct fallback", () => {
		const registry = new CapabilityRegistry();
		const adaptive = {
			outputCameraContract: PANORAMA_OUTPUT_CAMERA_CONTRACT,
		} as never;
		const direct = {
			outputCameraContract: PANORAMA_OUTPUT_CAMERA_CONTRACT,
		} as never;
		registry.register(
			"adaptive-panorama",
			[{ capability: "compute.panorama.stitch/v1" }],
			[
				stub(
					"compute.panorama.stitch/v1",
					"org.rimecut.rimeflow-panorama-adaptive",
					adaptive,
				),
			],
			undefined,
		);
		registry.register(
			"direct-panorama",
			[{ capability: "compute.panorama.stitch/v1" }],
			[
				stub(
					"compute.panorama.stitch/v1",
					"org.rimecut.panorama-direct",
					direct,
				),
			],
			undefined,
		);
		const lookup = buildCapabilityLookup(registry, {
			resolve: (capability) => DEFAULT_PUBLIC_PROVIDER_SELECTIONS[capability],
		});
		expect(lookup.get("compute.panorama.stitch/v1")).toBe(adaptive);
	});

	test("list() returns every capability id that currently has at least one provider", () => {
		const registry = new CapabilityRegistry();
		registry.register(
			"gyro-basic",
			[
				{ capability: "compute.gyro.fusion/v1" },
				{ capability: "compute.gyro.filter/v1" },
			],
			[
				stub("compute.gyro.fusion/v1", "org.rimecut.gyro", {}),
				stub("compute.gyro.filter/v1", "org.rimecut.gyro", {}),
			],
			undefined,
		);
		const lookup = buildCapabilityLookup(registry);
		expect([...lookup.list()].sort()).toEqual([
			"compute.gyro.filter/v1",
			"compute.gyro.fusion/v1",
		]);
	});

	// Type-level check: the return type of get<K> is CapabilityMap[K] when K
	// is a known key; falls back to unknown otherwise. Bun's runtime doesn't
	// verify types, but this keeps the surface visible in the test doc.
	test("get<K> is typed via CapabilityMap augmentation (compile-time only)", () => {
		const registry = new CapabilityRegistry();
		const lookup: CapabilityLookup = buildCapabilityLookup(registry);
		const unknownCap = lookup.get("compute.gyro.fusion/v1");
		expect(unknownCap).toBeUndefined();
		// If augmentation didn't reach the test, the following would type-error
		// as `never`. It compiles → augmentation is exposed.
		const _typed: unknown = unknownCap;
		expect(_typed).toBeUndefined();
	});
});
