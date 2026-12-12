import { afterEach, expect, test } from "bun:test";
import type {
	CapabilityProvider,
	CodecBackendExtension,
	CodecBackendServices,
	CompositorService,
	PluginHostServices,
} from "@rimecut/api";
import { CODEC_BACKEND_API_VERSION, CodecBackendFailure } from "@rimecut/api";
import { buildWebCodecBackend } from "@rimecut/provider-web-codec";
import { compositorHost } from "@/services/renderer/compositor/compositor-host";
import { featureRegistry } from "../registry";

function createServices() {
	let invalidations = 0;
	const compositor: CompositorService = {
		ensureInitialized() {},
		getCanvas() {
			throw new Error("This dispatch test does not create a canvas");
		},
		syncTextures() {},
		render() {},
		invalidateFrameCache() {
			invalidations++;
		},
		renderLastFrame() {},
	};
	const services: CodecBackendServices = {
		compositor,
		media: {
			platform: "native",
			async probe() {
				return {};
			},
			async open() {
				return [];
			},
		},
		texture: {
			getDualTrackFrame: () => null,
			getExactFrame: async () => null,
		},
	};
	return { services, invalidations: () => invalidations };
}

async function registerProviders(
	id: string,
	providers: readonly CapabilityProvider[],
): Promise<PluginHostServices> {
	let host: PluginHostServices | undefined;
	expect(
		await featureRegistry.register(
			{
				id,
				name: id,
				getHandlers: () => [],
				getProviders: () => providers,
				init(services) {
					host = services;
				},
			},
			{
				id,
				type: "pipeline",
				apiVersion: "^0.5.0",
				provides: providers.map(({ capability }) => ({ capability })),
			},
			`test:${id}`,
		),
	).toBe(true);
	if (!host) throw new Error("Provider host was not initialized");
	return host;
}

async function registerNative(services: CodecBackendServices) {
	const backend: CodecBackendExtension = {
		...buildWebCodecBackend("windows"),
		id: "native",
		apiVersion: CODEC_BACKEND_API_VERSION,
		services,
	};
	return registerProviders("test-native-codec", [
		{
			providerId: "org.example.native-codec",
			capability: "runtime.media.codec/v1",
			implementation: backend,
			source: "manifest",
		},
	]);
}

async function registerPluginServices(services: CodecBackendServices) {
	return registerProviders("test-plugin-renderer", [
		{
			providerId: "org.example.renderer",
			capability: "render.frame.compositor/v1",
			implementation: services.compositor,
			source: "manifest",
		},
		{
			providerId: "org.example.texture",
			capability: "render.texture.pipeline/v1",
			implementation: services.texture,
			source: "manifest",
		},
		{
			providerId: "org.example.media",
			capability: "media.runtime.pipeline/v1",
			implementation: services.media,
			source: "manifest",
		},
	]);
}

afterEach(async () => {
	featureRegistry.setProviderLockSink(null);
	await featureRegistry.clear();
	const router = featureRegistry.getCodecBackendRouter();
	await router.unregister("native");
	await router.unregister("web");
});

test("startup drains a native preview activation failure before restoring Web services and locks", async () => {
	const router = featureRegistry.getCodecBackendRouter();
	router.register(buildWebCodecBackend("windows"));
	const native = createServices();
	const plugin = createServices();
	const events: string[] = [];
	const gate = Promise.withResolvers<void>();
	const draining = Promise.withResolvers<void>();
	const backend: CodecBackendExtension = {
		...buildWebCodecBackend("windows"),
		id: "native",
		services: native.services,
		async activate() {
			events.push("activate-native");
			throw new CodecBackendFailure({
				code: "gpu-interop-unavailable",
				recoverable: false,
				platformDetail: "WebView GPU texture streaming unavailable",
			});
		},
		async deactivate() {
			events.push("drain-native");
			draining.resolve();
			await gate.promise;
		},
	};
	const host = await registerProviders("test-failing-native", [
		{
			providerId: "org.example.native-codec",
			capability: "runtime.media.codec/v1",
			implementation: backend,
			source: "manifest",
		},
	]);
	await registerPluginServices(plugin.services);
	featureRegistry.setProviderLockSink(({ preference }) => {
		events.push(`locks:${preference}`);
	});
	const startup = featureRegistry.initializeCodecBackends({
		decode: "native",
		encode: "web",
	});
	try {
		await Promise.race([startup, draining.promise]);
		expect(events).toEqual(["activate-native", "drain-native"]);
		expect(router.getSnapshot().decode.selected).toBeNull();
	} finally {
		gate.resolve();
		await startup;
	}
	expect(await startup).toBe(true);
	expect(router.getSnapshot().decode).toMatchObject({
		selected: "web",
		terminalError: null,
	});
	expect(events).toEqual(["activate-native", "drain-native", "locks:web"]);
	expect(host.texture).toBe(plugin.services.texture);
	expect(host.media).toBe(plugin.services.media);
	compositorHost.invalidateFrameCache();
	expect(native.invalidations()).toBe(0);
	expect(plugin.invalidations()).toBe(1);
	featureRegistry.setProviderLockSink(null);
	expect(await featureRegistry.selectCodecBackend("decode", "native")).toBe(
		false,
	);
	expect(router.getSnapshot().decode.terminalError?.code).toBe(
		"gpu-interop-unavailable",
	);
});

test("startup restores Web encode after native capability probing fails", async () => {
	const router = featureRegistry.getCodecBackendRouter();
	router.register(buildWebCodecBackend("windows"));
	router.register({
		...buildWebCodecBackend("windows"),
		id: "native",
		capabilities() {
			throw new Error("native codec plugin is not loaded");
		},
	});
	expect(
		await featureRegistry.initializeCodecBackends({
			decode: "web",
			encode: "native",
		}),
	).toBe(true);
	expect(router.getSnapshot().encode).toMatchObject({
		selected: "web",
		terminalError: null,
	});
	expect(await featureRegistry.selectCodecBackend("encode", "native")).toBe(
		false,
	);
	expect(router.getSnapshot().encode.terminalError?.platformDetail).toBe(
		"native codec plugin is not loaded",
	);
});

test("startup refuses Web fallback when native teardown fails", async () => {
	const router = featureRegistry.getCodecBackendRouter();
	let webActivations = 0;
	router.register({
		...buildWebCodecBackend("windows"),
		activate({ operation }) {
			if (operation === "decode") webActivations++;
		},
	});
	router.register({
		...buildWebCodecBackend("windows"),
		id: "native",
		activate() {
			throw new Error("preview unavailable");
		},
		deactivate() {
			throw new Error("GPU resources still owned");
		},
	});
	expect(
		await featureRegistry.initializeCodecBackends({
			decode: "native",
			encode: "web",
		}),
	).toBe(false);
	expect(router.getSnapshot().decode.selected).toBeNull();
	expect(router.getSnapshot().decode.terminalError?.platformDetail).toBe(
		"preview unavailable",
	);
	expect(webActivations).toBe(0);
});

test("startup reports the Web fallback failure when neither backend can activate", async () => {
	const router = featureRegistry.getCodecBackendRouter();
	for (const id of ["web", "native"] as const) {
		router.register({
			...buildWebCodecBackend("windows"),
			id,
			activate({ operation }) {
				if (operation === "decode")
					throw new Error(`${id} preview unavailable`);
			},
		});
	}
	expect(
		await featureRegistry.initializeCodecBackends({
			decode: "native",
			encode: "web",
		}),
	).toBe(false);
	expect(router.getSnapshot().decode).toMatchObject({
		selected: null,
		configured: "web",
		terminalError: { platformDetail: "web preview unavailable" },
	});
});

test("startup restores Web when a saved codec backend is absent", async () => {
	const router = featureRegistry.getCodecBackendRouter();
	router.register(buildWebCodecBackend("windows"));
	expect(
		await featureRegistry.initializeCodecBackends({
			decode: "native",
			encode: "native",
		}),
	).toBe(true);
	expect(router.getSnapshot().decode).toMatchObject({
		configured: "web",
		selected: "web",
		terminalError: null,
	});
	expect(router.getSnapshot().encode).toMatchObject({
		configured: "web",
		selected: "web",
		terminalError: null,
	});

	expect(await featureRegistry.selectCodecBackend("decode", "native")).toBe(
		false,
	);
	expect(router.getSnapshot().decode.terminalError?.code).toBe(
		"plugin-not-loaded",
	);
});

test("startup honors a saved native codec when its backend is registered", async () => {
	const router = featureRegistry.getCodecBackendRouter();
	router.register(buildWebCodecBackend("windows"));
	await registerNative(createServices().services);
	expect(
		await featureRegistry.initializeCodecBackends({
			decode: "native",
			encode: "web",
		}),
	).toBe(true);
	expect(router.getSnapshot().decode.selected).toBe("native");
	expect(router.getSnapshot().encode.selected).toBe("web");
});

test("native decode keeps its complete service bundle and Web restores plugin services", async () => {
	const native = createServices();
	const plugin = createServices();
	const host = await registerNative(native.services);
	await registerPluginServices(plugin.services);
	featureRegistry
		.getCodecBackendRouter()
		.register(buildWebCodecBackend("windows"));

	expect(await featureRegistry.selectCodecBackend("decode", "native")).toBe(
		true,
	);
	expect(host.texture).toBe(native.services.texture);
	expect(host.media).toBe(native.services.media);
	compositorHost.invalidateFrameCache();
	expect(native.invalidations()).toBe(1);
	expect(plugin.invalidations()).toBe(0);

	expect(await featureRegistry.selectCodecBackend("decode", "web")).toBe(true);
	expect(host.texture).toBe(plugin.services.texture);
	expect(host.media).toBe(plugin.services.media);
	compositorHost.invalidateFrameCache();
	expect(plugin.invalidations()).toBe(1);
});

test("late plugin registration and removal cannot split the selected native service bundle", async () => {
	const native = createServices();
	const plugin = createServices();
	const host = await registerNative(native.services);
	expect(await featureRegistry.selectCodecBackend("decode", "native")).toBe(
		true,
	);

	await registerPluginServices(plugin.services);
	expect(host.texture).toBe(native.services.texture);
	expect(host.media).toBe(native.services.media);
	compositorHost.invalidateFrameCache();
	expect(native.invalidations()).toBe(1);
	expect(plugin.invalidations()).toBe(0);

	expect(await featureRegistry.unregister("test-plugin-renderer")).toBe(true);
	expect(host.texture).toBe(native.services.texture);
	expect(host.media).toBe(native.services.media);
	compositorHost.invalidateFrameCache();
	expect(native.invalidations()).toBe(2);
});

test("decode switching drains the old compositor before publishing Web services", async () => {
	const native = createServices();
	const gate = Promise.withResolvers<void>();
	let released = false;
	native.services.compositor.releaseSessionResources = async () => {
		await gate.promise;
		released = true;
	};
	await registerNative(native.services);
	featureRegistry
		.getCodecBackendRouter()
		.register(buildWebCodecBackend("windows"));
	expect(await featureRegistry.selectCodecBackend("decode", "native")).toBe(
		true,
	);
	let switched = false;
	const switching = featureRegistry
		.selectCodecBackend("decode", "web")
		.then((result) => {
			switched = true;
			return result;
		});
	try {
		for (let tick = 0; tick < 8; tick += 1) await Promise.resolve();
		expect(switched).toBe(false);
		expect(
			featureRegistry.getCodecBackendRouter().getSnapshot().decode.selected,
		).toBeNull();
	} finally {
		gate.resolve();
		await switching;
	}
	expect(released).toBe(true);
	expect(
		featureRegistry.getCodecBackendRouter().getSnapshot().decode.selected,
	).toBe("web");
});
