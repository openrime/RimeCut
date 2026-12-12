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
	getHandlers: () => [],
	getProviders: () => [trackingProvider],
};

export default trackingProviderModule;
