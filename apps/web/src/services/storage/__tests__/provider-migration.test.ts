import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { Mock } from "bun:test";
import type { ProjectDocument } from "@rimecut/api/headless";
import type { TProject } from "@/lib/project/types";
import { ZERO_MEDIA_TIME } from "@/lib/wasm";
import { IndexedDBAdapter } from "../indexeddb-adapter";
import { StorageService } from "../service";

interface Harness {
	readonly storage: StorageService;
	readonly records: Map<string, unknown>;
	get: Mock<(key: string) => Promise<unknown | null>>;
	getAll: Mock<() => Promise<unknown[]>>;
	set: Mock<(key: string, value: unknown) => Promise<void>>;
	restore(): void;
}

function createHarness(): Harness {
	const records = new Map<string, unknown>();
	const get = spyOn(IndexedDBAdapter.prototype, "get").mockImplementation(
		async (id) => structuredClone(records.get(id) ?? null),
	);
	const getAll = spyOn(IndexedDBAdapter.prototype, "getAll").mockImplementation(
		async () => [],
	);
	const set = spyOn(IndexedDBAdapter.prototype, "set").mockImplementation(
		async (id, value) => {
			records.set(id, structuredClone(value));
		},
	);
	return {
		storage: new StorageService(),
		records,
		get,
		getAll,
		set,
		restore() {
			get.mockRestore();
			getAll.mockRestore();
			set.mockRestore();
		},
	};
}

function storedProject(overrides: Record<string, unknown> = {}) {
	return {
		metadata: {
			id: "p1",
			name: "P1",
			duration: 0,
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-02T00:00:00.000Z",
		},
		scenes: [],
		currentSceneId: "",
		settings: {
			fps: { numerator: 30, denominator: 1 },
			canvasSize: { width: 640, height: 480 },
			background: { type: "color", color: "#000000" },
		},
		projectSchemaVersion: 2,
		providers: {},
		providerConfig: {},
		version: 1,
		...overrides,
	};
}

let harness: Harness;

beforeEach(() => {
	harness = createHarness();
});

afterEach(() => {
	harness.restore();
});

test("project load normalizes current provider identities and providerConfig keys", async () => {
	const config = { schemaVersion: 3, data: { threshold: 0.5, extra: [1, 2] } };
	harness.records.set(
		"p1",
		storedProject({
			providers: {
				"compute.tracking.track/v1": {
					providerId: "com.rimecut.tracking-yolov8n",
					capabilityVersion: "v1",
				},
			},
			providerConfig: { "com.rimecut.tracking-yolov8n": config },
		}),
	);
	const loaded = await harness.storage.loadProject({ id: "p1" });
	if (!loaded) throw new Error("project did not load");
	expect(loaded.project.providers).toEqual({
		"compute.tracking.track/v1": {
			providerId: "org.rimecut.tracking-yolov8n",
			capabilityVersion: "v1",
		},
	});
	expect(loaded.project.providerConfig).toEqual({
		"org.rimecut.tracking-yolov8n": config,
	});
	expect(loaded.project.metadata.updatedAt).toEqual(
		new Date("2026-01-02T00:00:00.000Z"),
	);
});

test("project load rejects a corrupted current provider schema", async () => {
	harness.records.set(
		"p1",
		storedProject({
			providers: {
				"compute.tracking.track/v1": {
					providerId: "org.rimecut.tracking",
					capabilityVersion: "not-a-version",
				},
			},
		}),
	);
	await expect(harness.storage.loadProject({ id: "p1" })).rejects.toThrow(
		/Invalid project provider state/,
	);
});

test("canonical bundle wins over stale legacy mirrors during load", async () => {
	const bundleConfig = { schemaVersion: 1, data: { opaque: true } };
	harness.records.set(
		"p1",
		storedProject({
			providers: {
				"compute.gyro.fusion/v1": {
					providerId: "org.rimecut.gyro",
					capabilityVersion: "v1",
				},
			},
			// Deliberately conflicting stale mirror keys: the canonical
			// bundle must still load and its config must not be consulted
			// or rewritten from these values.
			providerConfig: {
				"com.rimecut.rimeflow-gyro": {
					schemaVersion: 2,
					data: { stale: true },
				},
				"org.rimecut.rimeflow-gyro": {
					schemaVersion: 2,
					data: { conflicting: true },
				},
			},
			headlessDocumentBundle: {
				bundleVersion: 1,
				document: {
					projectId: "p1",
					schemaVersion: 2,
					revision: { counter: 9, hash: "last-command" },
					metadata: {
						title: "P1",
						createdAtMs: 0,
						updatedAtMs: 1000,
						host: { platform: "web", appVersion: "0.4.0" },
					},
					providers: {
						"compute.gyro.fusion/v1": {
							providerId: "com.rimecut.rimeflow-gyro",
							capabilityVersion: "v1",
							config: bundleConfig,
						},
					},
					timeline: {
						durationMicroseconds: 0,
						frameRateNumerator: 30,
						frameRateDenominator: 1,
						sampleRate: 48_000,
						channels: 2,
					},
					scenes: [],
				},
			},
		}),
	);
	const loaded = await harness.storage.loadProject({ id: "p1" });
	if (!loaded) throw new Error("project did not load");
	const bundle = loaded.project.headlessDocumentBundle;
	if (!bundle) throw new Error("canonical bundle dropped during load");
	expect(bundle.document.providers["compute.gyro.fusion/v1"]?.providerId).toBe(
		"org.rimecut.rimeflow-gyro",
	);
	expect(bundle.document.providers["compute.gyro.fusion/v1"]?.config).toEqual(
		bundleConfig,
	);
	expect(bundle.document.revision).toEqual({
		counter: 9,
		hash: "last-command",
	});
	expect(loaded.project.providers).toEqual({
		"compute.gyro.fusion/v1": {
			providerId: "org.rimecut.rimeflow-gyro",
			capabilityVersion: "v1",
		},
	});
	// The canonical authority does not rewrite the unused legacy mirror.
	expect(loaded.project.providerConfig).toEqual({
		"com.rimecut.rimeflow-gyro": {
			schemaVersion: 2,
			data: { stale: true },
		},
		"org.rimecut.rimeflow-gyro": {
			schemaVersion: 2,
			data: { conflicting: true },
		},
	});
	// Reading the authoritative checkpoint is safe, but an ambiguous legacy
	// map cannot be rewritten without losing one of its values.
	const original = structuredClone(harness.records.get("p1"));
	await expect(
		harness.storage.saveProject({ project: loaded.project }),
	).rejects.toThrow(/Provider identity migration conflict/);
	expect(harness.records.get("p1")).toEqual(original);
});

test("project save writes canonical identities and keeps the checkpoint opaque config", async () => {
	const bundleConfig = { schemaVersion: 1, data: { opaque: true } };
	const bundleDocument: ProjectDocument = {
		projectId: "p1",
		schemaVersion: 2,
		revision: { counter: 9, hash: "last-command" },
		metadata: {
			title: "P1",
			createdAtMs: 0,
			updatedAtMs: 1000,
			host: { platform: "web", appVersion: "0.4.0" },
		},
		providers: {
			"compute.gyro.fusion/v1": {
				providerId: "com.rimecut.rimeflow-gyro",
				capabilityVersion: "v1",
				config: bundleConfig,
			},
		},
		timeline: {
			durationMicroseconds: 0,
			frameRateNumerator: 30,
			frameRateDenominator: 1,
			sampleRate: 48_000,
			channels: 2,
		},
		scenes: [],
	};
	const project: TProject = {
		metadata: {
			id: "p1",
			name: "P1",
			createdAt: new Date(0),
			updatedAt: new Date(1000),
			duration: ZERO_MEDIA_TIME,
		},
		scenes: [],
		currentSceneId: "",
		settings: {
			fps: { numerator: 30, denominator: 1 },
			canvasSize: { width: 640, height: 480 },
			background: { type: "color", color: "#000000" },
		},
		projectSchemaVersion: 2,
		providers: {
			"compute.gyro.fusion/v1": {
				providerId: "org.rimecut.gyro",
				capabilityVersion: "v1",
			},
		},
		providerConfig: {
			"com.rimecut.rimeflow-gyro": { schemaVersion: 2, data: { stale: true } },
		},
		version: 1,
		headlessDocumentBundle: { bundleVersion: 1, document: bundleDocument },
	};
	await harness.storage.saveProject({ project });
	const stored = harness.records.get("p1") as {
		providers: unknown;
		providerConfig: unknown;
		headlessDocumentBundle: {
			document: { providers: Record<string, unknown> };
		};
	};
	expect(stored.providers).toEqual({
		"compute.gyro.fusion/v1": {
			providerId: "org.rimecut.rimeflow-gyro",
			capabilityVersion: "v1",
		},
	});
	expect(
		stored.headlessDocumentBundle.document.providers["compute.gyro.fusion/v1"],
	).toMatchObject({
		providerId: "org.rimecut.rimeflow-gyro",
		config: bundleConfig,
	});
	// Only the mirror key changes: canonical config never overwrites its data.
	expect(stored.providerConfig).toEqual({
		"org.rimecut.rimeflow-gyro": { schemaVersion: 2, data: { stale: true } },
	});
});
