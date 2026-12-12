import { describe, expect, test } from "bun:test";
import type {
	CapabilityProvider,
	PluginAssetService,
	RimeCutFeatureModule,
} from "@rimecut/api";
import type {
	GyroFilterProvider,
	GyroFusionProvider,
	GyroMethodCatalog,
} from "@rimecut/gyro-contract";
import type { PluginCandidate } from "@/lib/plugins/loader";
import { loadWorkerGyroProviders } from "../worker-gyro-provider";

const catalog: GyroMethodCatalog = {
	modes: ["offline"],
	fusion: [],
	smoothing: [],
	defaults: {
		mode: "offline",
		fusion: "fusion",
		smoothing: "smoothing",
		panoramaSmoothing: "smoothing",
	},
};

function providerPair(id: string, nextCatalog = catalog) {
	const fusion: GyroFusionProvider = {
		methodCatalog: nextCatalog,
		supportedMethods: [],
		supportsWorkerPreview: () => true,
		async integrate() {
			throw new Error("not used");
		},
		reintegrate() {},
		getCorrection() {
			return undefined;
		},
		getRollingShutterCorrections() {
			return undefined;
		},
		getFrameTransform() {
			return undefined;
		},
		updateParams() {},
		release() {},
	};
	const filter: GyroFilterProvider = {
		methodCatalog: nextCatalog,
		supportedMethods: [],
		async smooth() {},
	};
	const providers: readonly CapabilityProvider[] = [
		{
			providerId: id,
			capability: "compute.gyro.fusion/v1",
			implementation: fusion,
			source: "manifest",
		},
		{
			providerId: id,
			capability: "compute.gyro.filter/v1",
			implementation: filter,
			source: "manifest",
		},
	];
	return { fusion, filter, providers };
}

function candidate(
	id: string,
	featureModule: RimeCutFeatureModule,
	resolveAsset?: (path: string) => string,
	priority: "fallback" | "primary" = "primary",
): PluginCandidate {
	return {
		manifest: {
			id,
			type: "pipeline",
			apiVersion: "^0.5.0",
			provides: [
				{ capability: "compute.gyro.fusion/v1", priority },
				{ capability: "compute.gyro.filter/v1", priority },
			],
		},
		load: async () => {
			throw new Error("unexpected main-thread load");
		},
		loadWorker: async () => featureModule,
		source: `test:${id}`,
		resolveAsset,
	};
}

describe("Worker gyro provider bootstrap", () => {
	test("loads and initializes the first atomic Worker-capable pair", async () => {
		const pair = providerPair("provider-a");
		let assets: PluginAssetService | undefined;
		const featureModule: RimeCutFeatureModule = {
			id: "provider-a",
			name: "Provider A",
			getHandlers: () => [],
			getProviders: () => pair.providers,
			initWorker(services) {
				assets = services.assets;
			},
		};
		const loaded = await loadWorkerGyroProviders([
			candidate("provider-a", featureModule, (path) => `worker://${path}`),
		]);
		expect(loaded.providers).toEqual({
			fusion: pair.fusion,
			filter: pair.filter,
		});
		expect(assets?.resolve("engine.wasm")).toBe("worker://engine.wasm");
	});

	test("falls through when a higher-priority provider cannot initialize", async () => {
		const broken = providerPair("broken");
		const fallback = providerPair("fallback");
		const brokenModule: RimeCutFeatureModule = {
			id: "broken",
			name: "Broken",
			getHandlers: () => [],
			getProviders: () => broken.providers,
			initWorker() {
				throw new Error("worker unavailable");
			},
		};
		const fallbackModule: RimeCutFeatureModule = {
			id: "fallback",
			name: "Fallback",
			getHandlers: () => [],
			getProviders: () => fallback.providers,
		};
		const loaded = await loadWorkerGyroProviders([
			candidate("fallback", fallbackModule, undefined, "fallback"),
			candidate("broken", brokenModule),
		]);
		expect(loaded.providers.fusion).toBe(fallback.fusion);
	});

	test("rejects fusion and filter implementations from different catalogs", async () => {
		const fusion = providerPair("mixed-fusion");
		const filter = providerPair("mixed-filter", {
			...catalog,
			defaults: { ...catalog.defaults },
		});
		const featureModule: RimeCutFeatureModule = {
			id: "mixed",
			name: "Mixed",
			getHandlers: () => [],
			getProviders: () => [fusion.providers[0], filter.providers[1]],
		};
		await expect(
			loadWorkerGyroProviders([candidate("mixed", featureModule)]),
		).rejects.toThrow("no Worker-capable atomic gyro provider pair");
	});
});

test("prefers an atomic primary pair even when fallback is listed first", async () => {
	const entries = ["fallback", "primary"].map((id) => {
		const pair = providerPair(id);
		return {
			pair,
			candidate: candidate(
				id,
				{
					id,
					name: id,
					getHandlers: () => [],
					getProviders: () => pair.providers,
				},
				undefined,
				id === "fallback" ? "fallback" : "primary",
			),
		};
	});
	const loaded = await loadWorkerGyroProviders(
		entries.map((entry) => entry.candidate),
	);
	expect(loaded.providers.fusion).toBe(entries[1].pair.fusion);
	await loaded.dispose();
});
