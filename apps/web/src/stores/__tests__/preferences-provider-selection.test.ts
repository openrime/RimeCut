import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_PUBLIC_PROVIDER_SELECTIONS } from "@rimecut/api";
import {
	migratePersistedCodecPreference,
	sanitizeProviderSelections,
	stripStalePublicDefaultPins,
	usePreferencesStore,
} from "../preferences-store";

describe("provider selection preferences", () => {
	afterEach(() => {
		usePreferencesStore.getState().clearProviderSelections();
	});

	test("sanitizes persisted selections to grammar-valid capability/provider string pairs", () => {
		expect(
			sanitizeProviderSelections({
				"compute.gyro.fusion/v1": "org.rimecut.gyro",
				"gyro.filter/v1": "org.rimecut.invalid-two-segment",
				"compute.tracking.track/v1": "",
				"compute.panorama.stitch/v1": 42,
			}),
		).toEqual({
			"compute.gyro.fusion/v1": "org.rimecut.gyro",
		});
	});

	test("rejects non-object persisted selections", () => {
		expect(sanitizeProviderSelections(null)).toEqual({});
		expect(sanitizeProviderSelections([])).toEqual({});
		expect(sanitizeProviderSelections("invalid")).toEqual({});
	});

	test("stripStalePublicDefaultPins drops entries matching the retired public seed for pure-software compute capabilities", () => {
		expect(
			stripStalePublicDefaultPins({
				"compute.gyro.fusion/v1": "org.rimecut.gyro",
				"compute.gyro.filter/v1": "org.rimecut.gyro",
				"compute.tracking.track/v1": "org.rimecut.tracking",
				"runtime.media.codec/v1": "org.rimecut.web-codec",
			}),
		).toEqual({
			"runtime.media.codec/v1": "org.rimecut.web-codec",
		});
	});

	test("stripStalePublicDefaultPins keeps an intentional user or project pin that names a different provider id", () => {
		expect(
			stripStalePublicDefaultPins({
				"compute.gyro.fusion/v1": "com.rimecut.rimeflow-gyro",
				"compute.tracking.track/v1": "com.rimecut.tracking-yolov8n",
			}),
		).toEqual({
			"compute.gyro.fusion/v1": "com.rimecut.rimeflow-gyro",
			"compute.tracking.track/v1": "com.rimecut.tracking-yolov8n",
		});
	});

	test("sets and clears one capability selection without disturbing others", () => {
		const state = usePreferencesStore.getState();
		state.setProviderSelection(
			"compute.panorama.stitch/v1",
			"com.rimecut.panorama-adaptive",
		);
		expect(usePreferencesStore.getState().providerSelections).toEqual({
			...DEFAULT_PUBLIC_PROVIDER_SELECTIONS,
			"compute.panorama.stitch/v1": "com.rimecut.panorama-adaptive",
		});

		usePreferencesStore
			.getState()
			.setProviderSelection("compute.panorama.stitch/v1", null);
		// null deletes the entry (including the seeded default). The
		// public defaults return on `clearProviderSelections` and after
		// storage rehydrate.
		const { "compute.panorama.stitch/v1": _dropped, ...rest } =
			DEFAULT_PUBLIC_PROVIDER_SELECTIONS;
		expect(usePreferencesStore.getState().providerSelections).toEqual(rest);
	});

	test("clearProviderSelections resets to the public default ProviderSet", () => {
		usePreferencesStore
			.getState()
			.setProviderSelection(
				"compute.gyro.filter/v1",
				"org.example.custom-filter",
			);
		usePreferencesStore.getState().clearProviderSelections();
		expect(usePreferencesStore.getState().providerSelections).toEqual({
			...DEFAULT_PUBLIC_PROVIDER_SELECTIONS,
		});
	});

	test("sanitizes and persists canonical provider identities", () => {
		expect(
			sanitizeProviderSelections({
				"compute.tracking.track/v1": "com.rimecut.tracking-yolov8n",
				"compute.gyro.fusion/v1": "com.rimecut.rimeflow-gyro",
				"runtime.nn.inference/v1": "com.example.unknown",
			}),
		).toEqual({
			"compute.tracking.track/v1": "org.rimecut.tracking-yolov8n",
			"compute.gyro.fusion/v1": "org.rimecut.rimeflow-gyro",
			"runtime.nn.inference/v1": "com.example.unknown",
		});

		usePreferencesStore
			.getState()
			.setProviderSelection(
				"compute.tracking.track/v1",
				"com.rimecut.tracking-yolov8n",
			);
		expect(
			usePreferencesStore.getState().providerSelections[
				"compute.tracking.track/v1"
			],
		).toBe("org.rimecut.tracking-yolov8n");
	});

	test("persist rehydrates a v0 snapshot to version 1 without old identities", async () => {
		// Other suites may have initialized the singleton without localStorage.
		// A fresh browser-shaped process exercises actual hydration independently
		// of Bun's shared module cache, without replacing production store exports.
		const source = `
			const memory = new Map();
			Object.defineProperty(globalThis, "localStorage", {
				value: {
					getItem: (key) => memory.get(key) ?? null,
					setItem: (key, value) => memory.set(key, value),
					removeItem: (key) => memory.delete(key),
				},
				configurable: true,
			});
			const { usePreferencesStore: store } = await import(${JSON.stringify(new URL("../preferences-store.ts", import.meta.url).href)});
			const name = store.persist.getOptions().name;
			memory.set(name, JSON.stringify({
				state: { locale: "en", providerSelections: {
					"compute.gyro.fusion/v1": "org.rimecut.gyro",
					"compute.gyro.filter/v1": "com.rimecut.rimeflow-gyro",
					"compute.tracking.track/v1": "com.rimecut.tracking-yolov8n",
				}},
				version: 0,
			}));
			await store.persist.rehydrate();
			const first = store.getState().providerSelections;
			const persisted = memory.get(name);
			await store.persist.rehydrate();
			console.log(JSON.stringify({ first, persisted, second: store.getState().providerSelections }));
		`;
		const child = Bun.spawn([process.execPath, "--eval", source], {
			cwd: import.meta.dir,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exit, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(exit, stderr).toBe(0);
		const result = JSON.parse(stdout) as {
			first: Record<string, string>;
			persisted: string;
			second: Record<string, string>;
		};
		const expected = {
			...DEFAULT_PUBLIC_PROVIDER_SELECTIONS,
			"compute.gyro.filter/v1": "org.rimecut.rimeflow-gyro",
			"compute.tracking.track/v1": "org.rimecut.tracking-yolov8n",
		};
		expect(result.first).toEqual(expected);
		expect(JSON.parse(result.persisted)).toMatchObject({
			version: 2,
			state: { providerSelections: expected },
		});
		expect(result.persisted).not.toContain("com.rimecut.rimeflow-gyro");
		expect(result.second).toEqual(expected);
	});

	test("separates preferences storage from raw locale storage while migrating legacy JSON snapshots", async () => {
		const source = `
			const memory = new Map();
			Object.defineProperty(globalThis, "localStorage", {
				value: {
					getItem: (key) => memory.get(key) ?? null,
					setItem: (key, value) => memory.set(key, value),
					removeItem: (key) => memory.delete(key),
				},
				configurable: true,
			});
			Object.defineProperty(globalThis, "window", {
				value: globalThis,
				configurable: true,
			});
			Object.defineProperty(globalThis, "document", {
				value: { cookie: "" },
				configurable: true,
			});
			memory.set("rimecut-locale", JSON.stringify({
				state: {
					locale: "ja",
					mediaInspectorTab: "info",
					providerSelections: {
						"compute.tracking.track/v1": "org.rimecut.tracking-yolov8n",
					},
				},
				version: 1,
			}));
			const { readStoredLocale, LOCALE_STORAGE_KEY, PREFERENCES_STORAGE_KEY } = await import(${JSON.stringify(new URL("../../lib/i18n/index.ts", import.meta.url).href)});
			const { usePreferencesStore: store } = await import(${JSON.stringify(new URL("../preferences-store.ts", import.meta.url).href)});
			const legacyLocale = readStoredLocale();
			await store.persist.rehydrate();
			store.getState().setMediaInspectorTab("map");
			memory.set(LOCALE_STORAGE_KEY, "zh-CN");
			const updatedLocale = readStoredLocale();
			console.log(JSON.stringify({
				legacyLocale,
				updatedLocale,
				prefsKeyHasJson: Boolean(memory.get(PREFERENCES_STORAGE_KEY)?.startsWith("{")),
				rawLocaleValue: memory.get(LOCALE_STORAGE_KEY),
				migratedProvider: store.getState().providerSelections["compute.tracking.track/v1"],
			}));
		`;
		const child = Bun.spawn([process.execPath, "--eval", source], {
			cwd: import.meta.dir,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exit, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(exit, stderr).toBe(0);
		expect(JSON.parse(stdout)).toEqual({
			legacyLocale: "ja",
			updatedLocale: "zh-CN",
			prefsKeyHasJson: true,
			rawLocaleValue: "zh-CN",
			migratedProvider: "org.rimecut.tracking-yolov8n",
		});
	});

	test("defaults locale preference to system and persists system across rehydration", async () => {
		const source = `
			const memory = new Map();
			Object.defineProperty(globalThis, "localStorage", {
				value: {
					getItem: (key) => memory.get(key) ?? null,
					setItem: (key, value) => memory.set(key, value),
					removeItem: (key) => memory.delete(key),
				},
				configurable: true,
			});
			const { usePreferencesStore: store } = await import(${JSON.stringify(new URL("../preferences-store.ts", import.meta.url).href)});
			const initial = store.getState().locale;
			store.getState().setLocale("zh-CN");
			const pinned = store.getState().locale;
			store.getState().setLocale("system");
			await store.persist.rehydrate();
			const afterSystemRehydrate = store.getState().locale;
			const name = store.persist.getOptions().name;
			memory.set(name, JSON.stringify({ state: { locale: "unsupported-lang" }, version: 1 }));
			await store.persist.rehydrate();
			const afterInvalidRehydrate = store.getState().locale;
			console.log(JSON.stringify({
				initial,
				pinned,
				afterSystemRehydrate,
				afterInvalidRehydrate,
			}));
		`;
		const child = Bun.spawn([process.execPath, "--eval", source], {
			cwd: import.meta.dir,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exit, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(exit, stderr).toBe(0);
		expect(JSON.parse(stdout)).toEqual({
			initial: "system",
			pinned: "zh-CN",
			afterSystemRehydrate: "system",
			afterInvalidRehydrate: "system",
		});
	});

	test("migrates v1 split { decode, encode } codec preferences onto unified v2 codec preference", async () => {
		expect(
			migratePersistedCodecPreference(
				{ decode: "native", encode: "web" },
				"web",
			),
		).toBe("native");
		expect(
			migratePersistedCodecPreference(
				{ decode: "web", encode: "native" },
				"web",
			),
		).toBe("web");
		expect(migratePersistedCodecPreference({ encode: "native" }, "web")).toBe(
			"native",
		);
		expect(migratePersistedCodecPreference("com.acme.vaapi-codec", "web")).toBe(
			"com.acme.vaapi-codec",
		);
		expect(
			migratePersistedCodecPreference({ decode: "", encode: "" }, "web"),
		).toBe("web");

		const source = `
			const memory = new Map();
			Object.defineProperty(globalThis, "localStorage", {
				value: {
					getItem: (key) => memory.get(key) ?? null,
					setItem: (key, value) => memory.set(key, value),
					removeItem: (key) => memory.delete(key),
				},
				configurable: true,
			});
			const { usePreferencesStore: store } = await import(${JSON.stringify(new URL("../preferences-store.ts", import.meta.url).href)});
			const name = store.persist.getOptions().name;
			memory.set(name, JSON.stringify({
				state: {
					locale: "en",
					codec: { decode: "native", encode: "web" },
				},
				version: 1,
			}));
			await store.persist.rehydrate();
			const migrated = store.getState().codec;
			const persisted = JSON.parse(memory.get(name));
			store.getState().setCodecBackend("com.acme.vaapi-codec");
			await store.persist.rehydrate();
			const thirdParty = store.getState().codec;
			console.log(JSON.stringify({ migrated, version: persisted.version, persistedCodec: persisted.state.codec, thirdParty }));
		`;
		const child = Bun.spawn([process.execPath, "--eval", source], {
			cwd: import.meta.dir,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exit, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(exit, stderr).toBe(0);
		expect(JSON.parse(stdout)).toEqual({
			migrated: "native",
			version: 2,
			persistedCodec: "native",
			thirdParty: "com.acme.vaapi-codec",
		});
	});
});
