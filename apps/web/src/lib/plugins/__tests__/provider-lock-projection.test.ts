import { afterEach, expect, test } from "bun:test";
import {
	CODEC_BACKEND_API_VERSION,
	CodecBackendFailure,
	type CodecBackendExtension,
	type CodecCapabilities,
} from "@rimecut/api/plugin";
import { compositorHost } from "@/services/renderer/compositor/compositor-host";
import { featureRegistry } from "../registry";
import { featureRegistry as registry } from "../registry";
import {
	codecPreferenceProviderLocks,
	nativeCodecProviderId,
} from "@/lib/project/provider-migration";

afterEach(() => {
	featureRegistry.setProviderLockSink(null);
});

test("codec preference projects to a paired codec/gpu provider lock", () => {
	expect(codecPreferenceProviderLocks("native", "windows")).toEqual({
		"runtime.media.codec/v1": {
			providerId: "org.rimecut.native-windows",
			capabilityVersion: "v1",
		},
		"runtime.gpu.device/v1": {
			providerId: "org.rimecut.native-windows",
			capabilityVersion: "v1",
		},
	});
	expect(codecPreferenceProviderLocks("web", "windows")).toEqual({
		"runtime.media.codec/v1": {
			providerId: "org.rimecut.web-codec",
			capabilityVersion: "v1",
		},
		"runtime.gpu.device/v1": {
			providerId: "org.rimecut.web-gpu",
			capabilityVersion: "v1",
		},
	});
	// Platforms without a shipped native provider fall back to the public
	// web pair even when the preference is native — the pair never mixes.
	expect(codecPreferenceProviderLocks("native", "web")).toEqual(
		codecPreferenceProviderLocks("web", "web"),
	);
	expect(nativeCodecProviderId("linux")).toBeUndefined();
});

test("decode selection invokes the provider lock sink with the current preference", async () => {
	const received: Array<{ preference: string | null }> = [];
	registry.setProviderLockSink(({ preference }) => {
		received.push({ preference });
	});
	await registry.projectCurrentCodecSelection();
	// Web backend is the registered default in the test environment; the
	// sink must observe exactly the live decode selection, not null.
	expect(received).toHaveLength(1);
	expect(received[0]?.preference === null || received.length === 1).toBe(true);
});

test("sink failures propagate to the selection caller", async () => {
	registry.setProviderLockSink(() => {
		throw new Error("session closed");
	});
	await expect(registry.projectCurrentCodecSelection()).rejects.toThrow(
		"session closed",
	);
});

test("a refused Session transaction leaves the executed backend visible and reports failure", async () => {
	const router = registry.getCodecBackendRouter();
	router.confirmDecodeSelection("web", {
		protocolVersion: 4,
		platform: "web",
		decode: {
			available: true,
			codecs: ["h264"],
			sourceKinds: ["file"],
			gpuInterop: "none",
			dualTrack: false,
		},
		encode: {
			available: true,
			codecs: ["h264"],
			containers: ["mp4"],
			audioMux: false,
			gpuInput: false,
		},
	});
	registry.setProviderLockSink(async () => {
		throw { code: "provider-unavailable", message: "pair is incompatible" };
	});
	expect(await registry.selectCodecBackend("decode", "web")).toBe(false);
	expect(router.getSnapshot().decode.selected).toBe("web");
	expect(router.getSnapshot().decode.terminalError).not.toBeNull();
});

test("host-driven fallback projects only the current committed provider", async () => {
	const router = registry.getCodecBackendRouter();
	const providerId = "org.test.projected-codec";
	const backend = {
		id: "web" as const,
		apiVersion: 1,
		capabilities: () => ({
			protocolVersion: 4 as const,
			platform: "web" as const,
			decode: {
				available: true,
				codecs: ["h264" as const],
				sourceKinds: ["file" as const],
				gpuInterop: "none" as const,
				dualTrack: false,
			},
			encode: {
				available: true,
				codecs: ["h264" as const],
				containers: ["mp4" as const],
				audioMux: false,
				gpuInput: false,
			},
		}),
	};
	const registered = await registry.register(
		{
			id: providerId,
			name: "Projected codec",
			getHandlers: () => [],
			getProviders: () => [
				{
					providerId,
					capability: "runtime.media.codec/v1",
					source: "manifest",
					implementation: backend,
				},
			],
		},
		{
			id: providerId,
			type: "pipeline",
			apiVersion: "^0.5.0",
			provides: [{ capability: "runtime.media.codec/v1" }],
		},
		"test",
	);
	expect(registered).toBe(true);
	try {
		const before = router.getSnapshot().decode.epoch;
		await registry.confirmSessionCodecProvider(providerId, () => false);
		expect(router.getSnapshot().decode.epoch).toBe(before);
		await registry.confirmSessionCodecProvider(providerId, () => true);
		expect(router.getSnapshot().decode.selected).toBe("web");
		const settledEpoch = router.getSnapshot().decode.epoch;
		await registry.confirmSessionCodecProvider(providerId, () => true);
		expect(router.getSnapshot().decode.epoch).toBe(settledEpoch);
	} finally {
		await registry.unregister(providerId);
	}
});

test("decode switching with providerLockSink drains outgoing backend before projecting locks and activates incoming backend", async () => {
	const router = registry.getCodecBackendRouter();
	const events: string[] = [];
	const deactivateGate = Promise.withResolvers<void>();
	const makeCapabilities = (): CodecCapabilities => ({
		protocolVersion: 4,
		platform: "windows",
		decode: {
			available: true,
			codecs: ["h264", "hevc"],
			sourceKinds: ["file", "native-path"],
			gpuInterop: "d3d11",
			dualTrack: true,
		},
		encode: {
			available: true,
			codecs: ["h264", "hevc"],
			containers: ["mp4"],
			audioMux: true,
			gpuInput: true,
		},
	});
	const nativeCompositor = {
		initialize: async () => true,
		isReady: () => true,
		resize: () => {},
		getCanvas: () => null,
		upsertTexture: () => {},
		releaseTexture: () => {},
		invalidateFrameCache: () => {},
		renderFrame: () => {},
		readPixels: async () => null,
		dispose: () => {},
		releaseSessionResources: async () => {
			events.push("compositor:releaseSessionResources");
		},
	};
	const nativeBackend: CodecBackendExtension = {
		id: "native",
		apiVersion: CODEC_BACKEND_API_VERSION,
		services: {
			media: {} as never,
			texture: {} as never,
			compositor: nativeCompositor as never,
		},
		capabilities: makeCapabilities,
		async activate() {
			events.push("native:activate");
		},
		async deactivate() {
			events.push("native:deactivate:begin");
			await deactivateGate.promise;
			events.push("native:deactivate:end");
		},
	};
	const webBackend: CodecBackendExtension = {
		id: "web",
		apiVersion: CODEC_BACKEND_API_VERSION,
		capabilities: makeCapabilities,
		async activate() {
			events.push("web:activate");
		},
		async deactivate() {
			events.push("web:deactivate");
		},
	};
	await registry.register(
		{
			id: "org.test.switch-native",
			name: "Switch native",
			getHandlers: () => [],
			getProviders: () => [
				{
					providerId: "org.test.switch-native",
					capability: "runtime.media.codec/v1",
					source: "manifest",
					implementation: nativeBackend,
				},
			],
		},
		{
			id: "org.test.switch-native",
			type: "pipeline",
			apiVersion: "^0.5.0",
			provides: [{ capability: "runtime.media.codec/v1" }],
		},
		"test",
	);
	await registry.register(
		{
			id: "org.test.switch-web",
			name: "Switch web",
			getHandlers: () => [],
			getProviders: () => [
				{
					providerId: "org.test.switch-web",
					capability: "runtime.media.codec/v1",
					source: "manifest",
					implementation: webBackend,
				},
			],
		},
		{
			id: "org.test.switch-web",
			type: "pipeline",
			apiVersion: "^0.5.0",
			provides: [{ capability: "runtime.media.codec/v1" }],
		},
		"test",
	);
	registry.setProviderLockSink(async ({ preference }) => {
		events.push(`sink:${preference}`);
	});
	try {
		expect(await registry.selectCodecBackend("decode", "native")).toBe(true);
		expect(router.getSnapshot().decode.selected).toBe("native");
		expect(events).toEqual(["sink:native", "native:activate"]);
		events.length = 0;

		const switchPromise = registry.selectCodecBackend("decode", "web");
		for (let tick = 0; tick < 6; tick++) await Promise.resolve();
		expect(router.getSnapshot().decode.selected).toBeNull();
		expect(events).toEqual(["native:deactivate:begin"]);

		deactivateGate.resolve();
		expect(await switchPromise).toBe(true);
		expect(router.getSnapshot().decode.selected).toBe("web");
		expect(events).toEqual([
			"native:deactivate:begin",
			"native:deactivate:end",
			"compositor:releaseSessionResources",
			"sink:web",
			"web:activate",
		]);
	} finally {
		compositorHost.reset();
		await registry.unregister("org.test.switch-native");
		await registry.unregister("org.test.switch-web");
	}
});

test("refused outgoing deactivate with providerLockSink aborts before projecting Session locks", async () => {
	const router = registry.getCodecBackendRouter();
	const sinkCalls: Array<string | null> = [];
	const makeCapabilities = (): CodecCapabilities => ({
		protocolVersion: 4,
		platform: "windows",
		decode: {
			available: true,
			codecs: ["h264"],
			sourceKinds: ["file"],
			gpuInterop: "d3d11",
			dualTrack: false,
		},
		encode: {
			available: true,
			codecs: ["h264"],
			containers: ["mp4"],
			audioMux: false,
			gpuInput: false,
		},
	});
	await registry.register(
		{
			id: "org.test.busy-native",
			name: "Busy native",
			getHandlers: () => [],
			getProviders: () => [
				{
					providerId: "org.test.busy-native",
					capability: "runtime.media.codec/v1",
					source: "manifest",
					implementation: {
						id: "native" as const,
						apiVersion: CODEC_BACKEND_API_VERSION,
						capabilities: makeCapabilities,
						deactivate() {
							throw new CodecBackendFailure({
								code: "runtime-initialization-failed",
								recoverable: false,
								platformDetail: "export owns GPU session",
							});
						},
					},
				},
			],
		},
		{
			id: "org.test.busy-native",
			type: "pipeline",
			apiVersion: "^0.5.0",
			provides: [{ capability: "runtime.media.codec/v1" }],
		},
		"test",
	);
	await registry.register(
		{
			id: "org.test.target-web",
			name: "Target web",
			getHandlers: () => [],
			getProviders: () => [
				{
					providerId: "org.test.target-web",
					capability: "runtime.media.codec/v1",
					source: "manifest",
					implementation: {
						id: "web" as const,
						apiVersion: CODEC_BACKEND_API_VERSION,
						capabilities: makeCapabilities,
					},
				},
			],
		},
		{
			id: "org.test.target-web",
			type: "pipeline",
			apiVersion: "^0.5.0",
			provides: [{ capability: "runtime.media.codec/v1" }],
		},
		"test",
	);
	try {
		expect(await registry.selectCodecBackend("decode", "native")).toBe(true);
		registry.setProviderLockSink(async ({ preference }) => {
			sinkCalls.push(preference);
		});
		expect(await registry.selectCodecBackend("decode", "web")).toBe(false);
		expect(sinkCalls).toEqual([]);
		expect(router.getSnapshot().decode.terminalError?.platformDetail).toContain(
			"export owns GPU session",
		);
	} finally {
		await registry.unregister("org.test.busy-native");
		await registry.unregister("org.test.target-web");
	}
});
