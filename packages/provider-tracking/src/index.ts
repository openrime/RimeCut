/**
 * `@rimecut/provider-tracking` — Lucas-Kanade optical-flow
 * `TrackingMethod` implementation (docs/rimecut-refactor.md §14.1.5).
 * Consumes the shared TrackingMethod interface and WASM accessor from
 * `@rimecut/tracking-contract`; framework consumes this package's
 * `LKTrackingMethod` through the `compute.tracking.track/v1`
 * capability seam.
 */

import type { RimeCutFeatureModule } from "@rimecut/api";
import type { RuntimeProviderFactory } from "@rimecut/api/headless/host";
import type { TrackerProvider } from "@rimecut/tracking-contract";
import { LkTrackerProvider, trackingProvider } from "./lk-tracking-provider";
export { LKTrackingMethod } from "./lk-tracking-method";
export { LkTrackerProvider, trackingProvider };
export const TRACKING_PROVIDER_ID = "org.rimecut.tracking";

export function createTrackingProviderFactory(): RuntimeProviderFactory<TrackerProvider> {
	const descriptor = {
		providerId: TRACKING_PROVIDER_ID,
		capability: "compute.tracking.track/v1",
		capabilityVersion: "v1",
		priority: "fallback" as const,
		platforms: ["web", "macos", "windows", "linux", "ios", "android"] as const,
	};
	return {
		descriptor,
		async acquire() {
			const implementation = new LkTrackerProvider();
			return {
				descriptor,
				implementation,
				async activate() {},
				async drain() {},
				async deactivate() {},
				async dispose() {
					implementation.dispose();
				},
			};
		},
	};
}

/** Vendor-declared algorithm coverage; the host uses this index for
 * algorithm→provider resolution instead of name heuristics (AGENTS.md §6.1). */
export const TRACKING_ALGORITHMS: readonly {
	readonly providerId: string;
	readonly algorithms: readonly string[];
}[] = [
	{
		providerId: TRACKING_PROVIDER_ID,
		algorithms: ["lk"],
	},
];

export const trackingProviderModule: RimeCutFeatureModule = {
	id: TRACKING_PROVIDER_ID,
	name: "RimeCut Tracking Provider",
	i18n: {
		namespace: "provider.tracking",
		messages: {
			en: {
				"model.lk": "LK optical flow",
				"model.lk_short": "LK optical flow (fast)",
			},
			"zh-CN": {
				"model.lk": "LK 光流法",
				"model.lk_short": "LK 光流法（快速）",
			},
			"zh-TW": {
				"model.lk": "LK 光流法",
				"model.lk_short": "LK 光流法（快速）",
			},
			ja: {
				"model.lk": "LK オプティカルフロー",
				"model.lk_short": "LK オプティカルフロー（高速）",
			},
			es: {
				"model.lk": "Flujo óptico LK",
				"model.lk_short": "Flujo óptico LK (rápido)",
			},
			de: {
				"model.lk": "LK Optischer Fluss",
				"model.lk_short": "LK Optischer Fluss (schnell)",
			},
			fr: {
				"model.lk": "Flux optique LK",
				"model.lk_short": "Flux optique LK (rapide)",
			},
			it: {
				"model.lk": "Flusso ottico LK",
				"model.lk_short": "Flusso ottico LK (veloce)",
			},
			nl: {
				"model.lk": "LK optische stroom",
				"model.lk_short": "LK optische stroom (snel)",
			},
		},
	},
	getHandlers: () => [],
	getProviders: () => [trackingProvider],
};

export default trackingProviderModule;
