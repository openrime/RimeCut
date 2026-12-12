/**
 * Integration test: FeatureRegistry <-> CapabilityRegistry contract seam.
 *
 * Covers docs/rimecut-refactor.md §5.1 rule 2 fallback behavior:
 * - Manifest ↔ getProviders() mismatch: hard reject, rollback, other plugins
 *   keep loading.
 * - requiresCapabilities unresolved: hard reject before init/handler/provider
 *   registration; other plugins keep loading.
 * - init() throws: rollback capability entries the plugin had installed.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
	AnyInjectionHandler,
	CapabilityProvider,
	PluginManifest,
	RimeCutFeatureModule,
} from "@rimecut/api";
import {
	capabilityRegistry,
	preflightCapabilityRequirements,
} from "../capability-registry";
import { injectionDispatcher } from "../dispatcher";
import { featureRegistry } from "../registry";

async function reset(): Promise<void> {
	await featureRegistry.clear();
	capabilityRegistry.clear();
}

function stubModule(
	id: string,
	overrides: Partial<RimeCutFeatureModule> = {},
): RimeCutFeatureModule {
	return {
		id,
		name: id,
		getHandlers: () => [],
		...overrides,
	};
}

function stubManifest(
	id: string,
	overrides: Partial<PluginManifest> = {},
): PluginManifest {
	return {
		id,
		type: "content",
		apiVersion: "^0.5.0",
		...overrides,
	};
}

function stubProvider(
	capability: string,
	providerId: string,
	source: CapabilityProvider["source"] = "manifest",
): CapabilityProvider {
	return {
		providerId,
		capability,
		implementation: {},
		source,
	} as unknown as CapabilityProvider;
}

const handler = (featureId: string): AnyInjectionHandler =>
	({
		featureId,
		point: "media.typeDetect",
		priority: 0,
		handle: () => ({ mediaType: "video" }),
	}) as unknown as AnyInjectionHandler;

describe("FeatureRegistry — capability seam fallback behavior", () => {
	afterEach(reset);

	test("manifest.provides mismatch rejects before init and leaves no capability entries", async () => {
		let initialized = false;
		const manifest = stubManifest("mock-panorama", {
			provides: [{ capability: "compute.panorama.stitch/v1" }],
		});
		const featureModule = stubModule("mock-panorama", {
			init: async () => {
				initialized = true;
			},
			getProviders: () => [
				stubProvider("compute.gyro.fusion/v1", "org.example.gyro"),
			],
		});
		const accepted = await featureRegistry.register(
			featureModule,
			manifest,
			"test:mock-panorama",
		);
		expect(accepted).toBe(false);
		expect(initialized).toBe(false);
		expect(featureRegistry.has("mock-panorama")).toBe(false);
		expect(capabilityRegistry.has("compute.panorama.stitch/v1")).toBe(false);
		expect(capabilityRegistry.has("compute.gyro.fusion/v1")).toBe(false);
	});

	test("other plugins keep loading after one is rejected", async () => {
		const bad = stubModule("mock-bad", {
			getProviders: () => [
				stubProvider("compute.gyro.fusion/v1", "org.example.rogue"),
			],
		});
		const badManifest = stubManifest("mock-bad", {
			provides: [{ capability: "compute.gyro.filter/v1" }],
		});
		expect(await featureRegistry.register(bad, badManifest, "test:bad")).toBe(
			false,
		);

		const good = stubModule("mock-good", {
			getProviders: () => [
				stubProvider("compute.gyro.fusion/v1", "org.example.good"),
			],
		});
		const goodManifest = stubManifest("mock-good", {
			provides: [{ capability: "compute.gyro.fusion/v1" }],
		});
		expect(
			await featureRegistry.register(good, goodManifest, "test:good"),
		).toBe(true);
		expect(featureRegistry.has("mock-good")).toBe(true);
		expect(capabilityRegistry.has("compute.gyro.fusion/v1")).toBe(true);
	});

	test("missing requiresCapabilities rejects before init and handler registration", async () => {
		let initialized = false;
		const manifest = stubManifest("mock-consumer", {
			requiresCapabilities: ["compute.tracking.detect/v1"],
		});
		const featureModule = stubModule("mock-consumer", {
			init: async () => {
				initialized = true;
			},
			getHandlers: () => [handler("mock-consumer")],
			getProviders: () => [
				stubProvider("compute.gyro.fusion/v1", "org.example.rogue"),
			],
		});
		expect(
			await featureRegistry.register(featureModule, manifest, "test:consumer"),
		).toBe(false);
		expect(initialized).toBe(false);
		expect(featureRegistry.has("mock-consumer")).toBe(false);
		expect(injectionDispatcher.has("media.typeDetect")).toBe(false);
		expect(capabilityRegistry.listCapabilities()).toEqual([]);
	});

	test("preflight sees providers regardless of candidate order", () => {
		const result = preflightCapabilityRequirements([
			{
				pluginId: "mock-consumer",
				source: "test:consumer",
				requiresCapabilities: ["compute.tracking.detect/v1"],
				providers: [],
			},
			{
				pluginId: "mock-provider",
				source: "test:provider",
				provides: [{ capability: "compute.tracking.detect/v1" }],
				providers: [
					stubProvider("compute.tracking.detect/v1", "org.example.tracker"),
				],
			},
		]);
		expect(result.rejected).toEqual(new Map());
		expect(result.availableCapabilities.has("compute.tracking.detect/v1")).toBe(
			true,
		);
	});

	test("rejects consumers of a provider that was itself rejected", () => {
		const result = preflightCapabilityRequirements([
			{
				pluginId: "consumer",
				source: "test:consumer",
				requiresCapabilities: ["compute.final.v1"],
				providers: [],
			},
			{
				pluginId: "middle",
				source: "test:middle",
				requiresCapabilities: ["compute.missing.v1"],
				provides: [{ capability: "compute.final.v1" }],
				providers: [stubProvider("compute.final.v1", "org.example.middle")],
			},
		]);
		expect([...result.rejected.keys()]).toEqual(["middle", "consumer"]);
		expect(result.availableCapabilities.size).toBe(0);
	});

	test("provider mismatch rejects its transitive consumer during preflight", () => {
		const result = preflightCapabilityRequirements([
			{
				pluginId: "consumer",
				source: "test:consumer",
				requiresCapabilities: ["compute.final.v1"],
				providers: [],
			},
			{
				pluginId: "mismatch",
				source: "test:mismatch",
				provides: [{ capability: "compute.final.v1" }],
				providers: [stubProvider("compute.other.v1", "org.example.mismatch")],
			},
		]);
		expect([...result.rejected.keys()]).toEqual(["mismatch", "consumer"]);
		expect(result.availableCapabilities.size).toBe(0);
	});

	test("init() failure disposes partial state and leaves no capability entries", async () => {
		let disposed = false;
		const manifest = stubManifest("mock-fail", {
			provides: [{ capability: "compute.gyro.fusion/v1" }],
		});
		const featureModule = stubModule("mock-fail", {
			init: async () => {
				throw new Error("intentional init failure");
			},
			dispose: async () => {
				disposed = true;
			},
			getProviders: () => [
				stubProvider("compute.gyro.fusion/v1", "org.example.gyro"),
			],
		});
		const accepted = await featureRegistry.register(
			featureModule,
			manifest,
			"test:mock-fail",
		);
		expect(accepted).toBe(false);
		expect(disposed).toBe(true);
		expect(featureRegistry.has("mock-fail")).toBe(false);
		expect(capabilityRegistry.has("compute.gyro.fusion/v1")).toBe(false);
	});

	test("unregister releases the plugin's capability entries", async () => {
		const manifest = stubManifest("mock-owner", {
			provides: [{ capability: "compute.gyro.fusion/v1" }],
		});
		const featureModule = stubModule("mock-owner", {
			getProviders: () => [
				stubProvider("compute.gyro.fusion/v1", "org.example.owner"),
			],
		});
		expect(
			await featureRegistry.register(featureModule, manifest, "test:owner"),
		).toBe(true);
		expect(capabilityRegistry.has("compute.gyro.fusion/v1")).toBe(true);
		expect(await featureRegistry.unregister("mock-owner")).toBe(true);
		expect(capabilityRegistry.has("compute.gyro.fusion/v1")).toBe(false);
	});

	test("unregister rebuilds host services without the removed provider", async () => {
		const stabilizer = {
			prepare: async () => {},
			getCorrection: () => undefined,
			getRollingShutterCorrections: () => undefined,
		};
		const manifest = stubManifest("mock-stabilizer", {
			provides: [{ capability: "feature.video.stabilization/v1" }],
		});
		const featureModule = stubModule("mock-stabilizer", {
			getProviders: () => [
				{
					providerId: "org.example.stabilizer",
					capability: "feature.video.stabilization/v1",
					implementation: stabilizer,
					source: "manifest",
				},
			],
		});

		expect(
			await featureRegistry.register(
				featureModule,
				manifest,
				"test:stabilizer",
			),
		).toBe(true);
		expect(featureRegistry.getStabilizerService()).toBe(stabilizer);
		expect(await featureRegistry.unregister("mock-stabilizer")).toBe(true);
		expect(featureRegistry.getStabilizerService()).not.toBe(stabilizer);
	});
});
