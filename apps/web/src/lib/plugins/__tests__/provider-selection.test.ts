import { describe, expect, test } from "bun:test";
import {
	resolveProviderSelection,
	updateProjectProviderSelection,
} from "../provider-selection";

describe("resolveProviderSelection", () => {
	test("project lock wins over profile selection", () => {
		expect(
			resolveProviderSelection({
				capability: "compute.gyro.fusion/v1",
				project: {
					"compute.gyro.fusion/v1": {
						providerId: "org.project.gyro",
						capabilityVersion: "v1",
					},
				},
				profile: {
					"compute.gyro.fusion/v1": "org.profile.gyro",
				},
			}),
		).toBe("org.project.gyro");
	});

	test("profile selection is used when project has no lock", () => {
		expect(
			resolveProviderSelection({
				capability: "compute.gyro.fusion/v1",
				project: {},
				profile: {
					"compute.gyro.fusion/v1": "org.profile.gyro",
				},
			}),
		).toBe("org.profile.gyro");
	});

	test("returns undefined when neither level selects a provider", () => {
		expect(
			resolveProviderSelection({
				capability: "compute.gyro.fusion/v1",
				project: {},
				profile: {},
			}),
		).toBeUndefined();
	});
});

describe("updateProjectProviderSelection", () => {
	test("sets one project provider lock without changing other selections", () => {
		expect(
			updateProjectProviderSelection({
				providers: {
					"compute.gyro.fusion/v1": {
						providerId: "org.rimecut.gyro",
						capabilityVersion: "v1",
					},
				},
				capability: "compute.panorama.stitch/v1",
				providerId: "org.rimecut.panorama-direct",
			}),
		).toEqual({
			"compute.gyro.fusion/v1": {
				providerId: "org.rimecut.gyro",
				capabilityVersion: "v1",
			},
			"compute.panorama.stitch/v1": {
				providerId: "org.rimecut.panorama-direct",
				capabilityVersion: "v1",
			},
		});
	});

	test("null removes only the requested project lock", () => {
		expect(
			updateProjectProviderSelection({
				providers: {
					"compute.gyro.fusion/v1": {
						providerId: "org.rimecut.gyro",
						capabilityVersion: "v1",
					},
					"compute.panorama.stitch/v1": {
						providerId: "org.rimecut.panorama-direct",
						capabilityVersion: "v1",
					},
				},
				capability: "compute.gyro.fusion/v1",
				providerId: null,
			}),
		).toEqual({
			"compute.panorama.stitch/v1": {
				providerId: "org.rimecut.panorama-direct",
				capabilityVersion: "v1",
			},
		});
	});

	test("canonicalizes persisted identities while retaining unrelated project choices", () => {
		const providers = {
			"compute.gyro.fusion/v1": {
				providerId: "com.example.gyro",
				capabilityVersion: "v1" as const,
			},
		};
		const next = updateProjectProviderSelection({
			providers,
			capability: "compute.tracking.track/v1",
			providerId: "com.rimecut.tracking-yolov8n",
		});
		expect(next["compute.tracking.track/v1"]?.providerId).toBe(
			"org.rimecut.tracking-yolov8n",
		);
		expect(next["compute.gyro.fusion/v1"]).toBe(
			providers["compute.gyro.fusion/v1"],
		);
		expect(Object.keys(providers)).toEqual(["compute.gyro.fusion/v1"]);
	});
});
