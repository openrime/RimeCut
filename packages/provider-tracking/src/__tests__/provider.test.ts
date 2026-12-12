import { describe, expect, test } from "bun:test";
import {
    createTrackingProviderFactory,
    trackingProviderModule,
} from "../index";

describe("trackingProviderModule", () => {
    test("provides the public track capability through a manifest provider", () => {
        expect(trackingProviderModule.getProviders?.()).toEqual([
            {
                providerId: "org.rimecut.tracking",
				capability: "compute.tracking.track/v1",
				implementation: expect.objectContaining({
					supportedAlgorithms: ["lk"],
				}),
				source: "manifest",
			},
		]);
	});
});

test("tracking runtime factory acquires independent session providers", async () => {
    const factory = createTrackingProviderFactory();
	const first = await factory.acquire({ sessionId: "one", platform: "web" });
	const second = await factory.acquire({ sessionId: "two", platform: "web" });

	expect(factory.descriptor).toMatchObject({
        providerId: "org.rimecut.tracking",
		capability: "compute.tracking.track/v1",
		capabilityVersion: "v1",
		priority: "fallback",
	});
	expect(first.implementation).not.toBe(second.implementation);
	await first.dispose();
	await second.dispose();
});
