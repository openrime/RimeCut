import { describe, expect, test } from "bun:test";
import {
	migrateProjectProviders,
	ProviderIdentityMigrationConflictError,
	projectProviderLocks,
} from "../provider-migration";

describe("migrateProjectProviders", () => {
	test("upgrades legacy extension selections into structured v2 locks", () => {
		const result = migrateProjectProviders({
			projectSchemaVersion: 1,
			settings: {
				extensions: {
					providers: {
						"compute.gyro.fusion/v1": "org.example.gyro",
					},
				},
			},
		});
		expect(result.projectSchemaVersion).toBe(2);
		expect(result.providers["compute.gyro.fusion/v1"]).toEqual({
			providerId: "org.example.gyro",
			capabilityVersion: "v1",
		});
		expect(result.providerConfig).toEqual({});
	});

	test("normalizes the six historic identities in legacy selections", () => {
		const result = migrateProjectProviders({
			projectSchemaVersion: 1,
			settings: {
				extensions: {
					providers: {
						"compute.tracking.track/v1": "com.rimecut.tracking-yolov8n",
						"compute.gyro.fusion/v1": "com.rimecut.rimeflow-gyro",
						"runtime.nn.inference/v1": "com.rimecut.rimeflow-onnx-base",
					},
				},
			},
		});
		expect(result.providers).toEqual({
			"compute.tracking.track/v1": {
				providerId: "org.rimecut.tracking-yolov8n",
				capabilityVersion: "v1",
			},
			"compute.gyro.fusion/v1": {
				providerId: "org.rimecut.rimeflow-gyro",
				capabilityVersion: "v1",
			},
			"runtime.nn.inference/v1": {
				providerId: "org.rimecut.rimeflow-onnx-base",
				capabilityVersion: "v1",
			},
		});
	});

	test("never invents provider locks from scene contents or the host platform", () => {
		const result = migrateProjectProviders({
			projectSchemaVersion: 1,
			settings: {
				extensions: {
					providers: {},
				},
			},
		});
		expect(result.providers).toEqual({});
		expect(result.providerConfig).toEqual({});
	});

	test("leaves unknown third-party provider ids unchanged", () => {
		const result = migrateProjectProviders({
			projectSchemaVersion: 2,
			providers: {
				"compute.tracking.track/v1": {
					providerId: "com.example.tracker",
					capabilityVersion: "v2",
				},
			},
			providerConfig: {},
			settings: {},
		});
		expect(result.providers["compute.tracking.track/v1"]).toEqual({
			providerId: "com.example.tracker",
			capabilityVersion: "v2",
		});
	});

	test("rejects a corrupted current schema instead of rebuilding it as legacy", () => {
		expect(() =>
			migrateProjectProviders({
				projectSchemaVersion: 2,
				providers: {
					"compute.tracking.track/v1": {
						providerId: "org.rimecut.tracking",
						capabilityVersion: "one",
					},
				},
				providerConfig: {},
				settings: {
					extensions: {
						providers: { "compute.gyro.fusion/v1": "org.rimecut.gyro" },
					},
				},
			}),
		).toThrow(/Invalid project provider state/);
	});

	test("renames providerConfig keys and preserves opaque config data", () => {
		const config = {
			schemaVersion: 3,
			data: { label: "com.rimecut.rimeflow-gyro", threshold: 0.6 },
		};
		const result = migrateProjectProviders({
			projectSchemaVersion: 2,
			providers: {
				"compute.gyro.fusion/v1": {
					providerId: "com.rimecut.rimeflow-gyro",
					capabilityVersion: "v1",
				},
			},
			providerConfig: { "com.rimecut.rimeflow-gyro": config },
			settings: {},
		});
		expect(result.providers["compute.gyro.fusion/v1"]?.providerId).toBe(
			"org.rimecut.rimeflow-gyro",
		);
		expect(result.providerConfig).toEqual({
			"org.rimecut.rimeflow-gyro": config,
		});
	});

	test("deduplicates structurally equal old and new providerConfig keys", () => {
		const data = { schemaVersion: 1, data: { b: 2, a: 1 } };
		const result = migrateProjectProviders({
			projectSchemaVersion: 2,
			providers: {},
			providerConfig: {
				"com.rimecut.rimeflow-tracking": data,
				"org.rimecut.rimeflow-tracking": {
					data: { a: 1, b: 2 },
					schemaVersion: 1,
				},
			},
			settings: {},
		});
		expect(Object.keys(result.providerConfig)).toEqual([
			"org.rimecut.rimeflow-tracking",
		]);
		expect(result.providerConfig["org.rimecut.rimeflow-tracking"]).toEqual({
			schemaVersion: 1,
			data: { a: 1, b: 2 },
		});
	});

	test("reports both conflicting providerConfig keys instead of choosing one", () => {
		let error: unknown;
		try {
			migrateProjectProviders({
				projectSchemaVersion: 2,
				providers: {},
				providerConfig: {
					"com.rimecut.rimeflow-tracking": {
						schemaVersion: 1,
						data: { threshold: 0.3 },
					},
					"org.rimecut.rimeflow-tracking": {
						schemaVersion: 1,
						data: { threshold: 0.9 },
					},
				},
				settings: {},
			});
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(ProviderIdentityMigrationConflictError);
		const conflict = error as ProviderIdentityMigrationConflictError;
		expect(conflict.path).toBe("providerConfig");
		expect([conflict.legacyKey, conflict.canonicalKey].sort()).toEqual([
			"com.rimecut.rimeflow-tracking",
			"org.rimecut.rimeflow-tracking",
		]);
		expect(conflict.message).toContain("com.rimecut.rimeflow-tracking");
		expect(conflict.message).toContain("org.rimecut.rimeflow-tracking");
	});

	test("is idempotent and does not mutate its input", () => {
		const providers = {
			"compute.tracking.track/v1": {
				providerId: "com.rimecut.tracking-yolov8n",
				capabilityVersion: "v1" as const,
			},
		};
		const providerConfig = {
			"com.rimecut.tracking-yolov8n": {
				schemaVersion: 1,
				data: { threshold: 0.5 },
			},
		};
		const snapshot = structuredClone({ providers, providerConfig });
		const once = migrateProjectProviders({
			projectSchemaVersion: 2,
			providers,
			providerConfig,
			settings: {},
		});
		const twice = migrateProjectProviders({
			projectSchemaVersion: 2,
			providers: once.providers,
			providerConfig: once.providerConfig,
			settings: {},
		});
		expect(twice).toEqual(once);
		expect({ providers, providerConfig }).toEqual(snapshot);
	});

	test("preserves authored capability versions while projecting canonical locks", () => {
		const locks = projectProviderLocks({
			"compute.tracking.track/v1": {
				providerId: "com.rimecut.tracking-yolov8n",
				capabilityVersion: "v2",
				config: { schemaVersion: 1, data: { x: 1 } },
			},
			"compute.gyro.fusion/v1": {
				providerId: "org.rimecut.gyro",
				capabilityVersion: "v1",
			},
		});
		expect(locks).toEqual({
			"compute.tracking.track/v1": {
				providerId: "org.rimecut.tracking-yolov8n",
				capabilityVersion: "v2",
			},
			"compute.gyro.fusion/v1": {
				providerId: "org.rimecut.gyro",
				capabilityVersion: "v1",
			},
		});
	});
});
