import { nativeCompositor } from "../shims/native-compositor";
import { expect, spyOn, test } from "bun:test";
import type {
	CodecBackendExtension,
	CodecCapabilities,
	CodecVideoCacheService,
	DecodedFrame,
} from "@rimecut/api";
import { CodecBackendRouter } from "@rimecut/api";
import {
	assertNativeOperationAvailable,
	createNativeHostFeature,
	publishGpuPlaybackTextures,
} from "./native-host-runtime";
import { NATIVE_CODEC_PROTOCOL_MAJOR } from "../tauri/native-codec-protocol.generated";

const NATIVE_CAPABILITIES: CodecCapabilities = {
	protocolVersion: NATIVE_CODEC_PROTOCOL_MAJOR,
	protocol: {
		major: NATIVE_CODEC_PROTOCOL_MAJOR,
		minor: 1,
		capabilities: ["exact-decode", "sequential-decode"],
	},
	platform: "windows",
	decode: {
		available: true,
		codecs: ["h264", "hevc"],
		sourceKinds: ["native-path"],
		gpuInterop: "d3d11",
		dualTrack: true,
	},
	encode: {
		available: true,
		codecs: ["h264"],
		containers: ["mp4"],
		audioMux: true,
		gpuInput: true,
	},
};

function createMockProviderVideoCache(
	events: string[],
): CodecVideoCacheService {
	return {
		attach() {},
		clearAll() {},
		clearVideo() {},
		cancelPendingSeeks() {},
		setPlaybackActive() {},
		setScrubbing() {},
		subscribe: () => () => {},
		releaseSourceOwner() {},
		async releaseAll(options) {
			events.push(options?.suspend ? "cache:suspend" : "cache");
		},
		resumeSessions() {
			events.push("cache:resume");
		},
		isSuspended: () => false,
		hasPendingSeek: () => false,
		getFrameAt: async () => null,
		getExactFrameAt: async () => null,
		getCurrentFrame: () => null,
		getDualFrameAtSync: () => null as DecodedFrame | null,
		hasSecondaryTrack: () => false,
	};
}

test("decoder-only native capability rejects encode activation", () => {
	const capabilities = {
		...NATIVE_CAPABILITIES,
		encode: { ...NATIVE_CAPABILITIES.encode, available: false },
	};
	expect(() => assertNativeOperationAvailable(capabilities, "encode")).toThrow(
		"encode is unavailable for native codec provider",
	);
});

test("selects native encode from Web decode by binding the Windows adapter before final capability preflight", async () => {
	let adapterBound = false;
	let gpuInitializations = 0;
	let capabilityQueries = 0;
	const status = spyOn(
		await import("../tauri/native-plugin"),
		"getNativePluginStatus",
	).mockResolvedValue({ loaded: true });
	const invoke = spyOn(
		await import("../tauri/native-plugin"),
		"invokeNative",
	).mockImplementation((async () => {
		capabilityQueries++;
		return {
			...NATIVE_CAPABILITIES,
			decode: {
				...NATIVE_CAPABILITIES.decode,
				gpuInterop: adapterBound ? "d3d11" : "none",
			},
			encode: {
				...NATIVE_CAPABILITIES.encode,
				available: adapterBound,
				codecs: adapterBound ? ["h264"] : [],
				containers: adapterBound ? ["mp4"] : [],
				audioMux: adapterBound,
				gpuInput: adapterBound,
			},
		};
	}) as never);
	const gpu = spyOn(nativeCompositor, "ensureGpuReady").mockImplementation(
		async () => {
			gpuInitializations++;
			adapterBound = true;
		},
	);
	try {
		const feature = createNativeHostFeature({
			id: "org.rimecut.native-host",
			name: "Native codec",
			providerId: "org.rimecut.native-windows",
		});
		const native = feature.getProviders?.()[0]
			?.implementation as CodecBackendExtension;
		expect(native.binding).toBe("native");
		const router = new CodecBackendRouter({ decode: "web", encode: "native" });
		expect(
			router.register({
				id: "web",
				apiVersion: 1,
				binding: "web",
				capabilities: () => ({ ...NATIVE_CAPABILITIES, platform: "web" }),
			}),
		).toBe(true);
		expect(router.register(native)).toBe(true);

		const initialized = await router.initialize();
		if (!initialized)
			throw new Error(
				JSON.stringify({
					snapshot: router.getSnapshot(),
					gpuInitializations,
					capabilityQueries,
				}),
			);
		expect(initialized).toBe(true);
		expect(gpuInitializations).toBe(1);
		expect(router.getSnapshot().decode.selected).toBe("web");
		expect(router.getSnapshot().encode.selected).toBe("native");
		expect(router.getSnapshot().encode.capabilities?.encode.available).toBe(
			true,
		);
	} finally {
		status.mockRestore();
		invoke.mockRestore();
		gpu.mockRestore();
	}
});

test("an older major native codec protocol is rejected while newer minor versions negotiate cleanly", () => {
	const olderMajor = {
		...NATIVE_CAPABILITIES,
		protocolVersion: NATIVE_CODEC_PROTOCOL_MAJOR - 1,
		protocol: {
			major: NATIVE_CODEC_PROTOCOL_MAJOR - 1,
			minor: 9,
			capabilities: [],
		},
	};
	expect(() => assertNativeOperationAvailable(olderMajor, "decode")).toThrow(
		`native codec protocol ${NATIVE_CODEC_PROTOCOL_MAJOR - 1}.9 is incompatible with host major ${NATIVE_CODEC_PROTOCOL_MAJOR}`,
	);

	const newerMinor = {
		...NATIVE_CAPABILITIES,
		protocolVersion: NATIVE_CODEC_PROTOCOL_MAJOR,
		protocol: {
			major: NATIVE_CODEC_PROTOCOL_MAJOR,
			minor: 7,
			capabilities: ["exact-decode", "vendor-tuning-v2"],
		},
	};
	expect(() =>
		assertNativeOperationAvailable(newerMinor, "decode", ["vendor-tuning-v2"]),
	).not.toThrow();
	expect(() =>
		assertNativeOperationAvailable(newerMinor, "decode", ["missing-feature"]),
	).toThrow("missing required capability flags: missing-feature");
});

test("native backend quiesces preview composition before releasing provider-owned videoCache and compositor resources on decode deactivation", async () => {
	const events: string[] = [];
	const providerCache = createMockProviderVideoCache(events);
	const drain = spyOn(
		nativeCompositor,
		"drainPreviewSession",
	).mockImplementation(async (cache) => {
		events.push("compositor:drain");
		await cache?.releaseAll?.({ suspend: true });
	});
	const compositor = spyOn(
		nativeCompositor,
		"releaseSessionResources",
	).mockImplementation(async () => {
		events.push("compositor");
	});
	const active = spyOn(nativeCompositor, "isExportActive").mockReturnValue(
		false,
	);
	try {
		const feature = createNativeHostFeature({
			id: "org.test.native",
			name: "test",
			providerId: "org.test.native",
			videoCache: providerCache,
		});
		const backend = feature.getProviders?.()[0]
			?.implementation as CodecBackendExtension;
		await backend.deactivate?.({ operation: "decode", epoch: 1 });
		expect(events).toEqual(["compositor:drain", "cache:suspend", "compositor"]);
		await backend.deactivate?.({ operation: "encode", epoch: 2 });
		expect(events).toEqual(["compositor:drain", "cache:suspend", "compositor"]);
	} finally {
		drain.mockRestore();
		compositor.mockRestore();
		active.mockRestore();
	}
});

test("third-party native codec provider registers with custom nativePluginId and refreshes post-GPU-init capabilities", async () => {
	const nativePlugin = await import("../tauri/native-plugin");
	let gpuAttached = false;
	const events: string[] = [];
	const providerCache = createMockProviderVideoCache(events);
	const queriedPluginIds: string[] = [];

	const statusSpy = spyOn(
		nativePlugin,
		"getNativePluginStatus",
	).mockImplementation(async (pluginId) => {
		queriedPluginIds.push(`status:${pluginId}`);
		return { loaded: true };
	});
	const invokeSpy = spyOn(nativePlugin, "invokeNative").mockImplementation(
		(async (pluginId: string, command: string) => {
			queriedPluginIds.push(`invoke:${pluginId}:${command}`);
			return {
				...NATIVE_CAPABILITIES,
				protocol: {
					major: NATIVE_CODEC_PROTOCOL_MAJOR,
					minor: 4,
					capabilities: ["exact-decode", "vaapi-dmabuf"],
				},
				decode: {
					...NATIVE_CAPABILITIES.decode,
					gpuInterop: gpuAttached ? "d3d11" : "none",
					dualTrack: gpuAttached,
				},
			};
		}) as never,
	);
	const gpuSpy = spyOn(nativeCompositor, "ensureGpuReady").mockImplementation(
		async () => {
			gpuAttached = true;
		},
	);
	const transportSpy = spyOn(
		nativeCompositor,
		"ensurePreviewTransport",
	).mockImplementation(async () => {
		gpuAttached = true;
	});
	try {
		const feature = createNativeHostFeature({
			id: "com.acme.vaapi-codec",
			name: "Acme VAAPI Codec",
			providerId: "com.acme.vaapi-codec",
			backendId: "com.acme.vaapi-codec",
			nativePluginId: "acme-vaapi-native",
			requiredProtocolCapabilities: ["vaapi-dmabuf"],
			videoCache: providerCache,
		});
		const backend = feature.getProviders?.()[0]
			?.implementation as CodecBackendExtension;
		expect(backend.id).toBe("com.acme.vaapi-codec");
		expect(backend.providerId).toBe("com.acme.vaapi-codec");
		expect(backend.nativePluginId).toBe("acme-vaapi-native");
		const before = await backend.capabilities();
		expect(before.decode.gpuInterop).toBe("none");
		await backend.activate?.({ operation: "decode", epoch: 1 });
		const after = await backend.capabilities();
		expect(after.decode.gpuInterop).toBe("d3d11");
		expect(after.decode.dualTrack).toBe(true);
		expect(events).toContain("cache:resume");
		expect(queriedPluginIds).toContain("status:acme-vaapi-native");
		expect(queriedPluginIds).toContain(
			"invoke:acme-vaapi-native:codec_capabilities",
		);
	} finally {
		statusSpy.mockRestore();
		invokeSpy.mockRestore();
		gpuSpy.mockRestore();
		transportSpy.mockRestore();
		nativeCompositor.bindPreviewVideoCache(null);
	}
});

test("publishGpuPlaybackTextures drains Windows stereo publications in one IPC without empty program passes", async () => {
	const platformSpy = spyOn(
		await import("@/lib/plugins/platform"),
		"getCurrentPlatform",
	).mockReturnValue("windows");
	const invokeSpy = spyOn(
		await import("../tauri/commands"),
		"invokeCommand",
	).mockResolvedValue(undefined);
	try {
		await publishGpuPlaybackTextures("preview-owner", [
			{
				textureId: "video:front:frame:0",
				width: 3840,
				height: 1920,
				timestamp: 0.04,
				sampleIndex: 1,
			},
			null,
			{
				textureId: "video:rear:frame:0",
				width: 3840,
				height: 1920,
				timestamp: 0.04,
				sampleIndex: 1,
			},
			undefined,
		]);
		expect(invokeSpy).toHaveBeenCalledTimes(1);
		expect(invokeSpy).toHaveBeenCalledWith("gpu_drain_native_publications", {
			expectedTextures: [
				{ textureId: "video:front:frame:0", width: 3840, height: 1920 },
				{ textureId: "video:rear:frame:0", width: 3840, height: 1920 },
			],
		});
		expect(
			invokeSpy.mock.calls.some(([cmd]) => cmd === "gpu_run_program_passes"),
		).toBe(false);
	} finally {
		platformSpy.mockRestore();
		invokeSpy.mockRestore();
	}
});

test("publishGpuPlaybackTextures propagates drain errors for pair retirement", async () => {
	const platformSpy = spyOn(
		await import("@/lib/plugins/platform"),
		"getCurrentPlatform",
	).mockReturnValue("windows");
	const invokeSpy = spyOn(
		await import("../tauri/commands"),
		"invokeCommand",
	).mockRejectedValue(new Error("publication texture missing"));
	try {
		await expect(
			publishGpuPlaybackTextures("preview-owner", [
				{
					textureId: "video:front:frame:0",
					width: 1920,
					height: 1080,
					timestamp: 0.04,
				},
			]),
		).rejects.toThrow("publication texture missing");
	} finally {
		platformSpy.mockRestore();
		invokeSpy.mockRestore();
	}
});

test("publishGpuPlaybackTextures skips IPC when empty or on non-Windows platforms", async () => {
	const platformSpy = spyOn(
		await import("@/lib/plugins/platform"),
		"getCurrentPlatform",
	).mockReturnValue("windows");
	const invokeSpy = spyOn(
		await import("../tauri/commands"),
		"invokeCommand",
	).mockResolvedValue(undefined);
	try {
		await publishGpuPlaybackTextures("preview-owner", [null, undefined]);
		expect(invokeSpy).not.toHaveBeenCalled();

		platformSpy.mockReturnValue("macos");
		await publishGpuPlaybackTextures("preview-owner", [
			{
				textureId: "video:front:frame:0",
				width: 1920,
				height: 1080,
				timestamp: 0.04,
			},
		]);
		expect(invokeSpy).not.toHaveBeenCalled();
	} finally {
		platformSpy.mockRestore();
		invokeSpy.mockRestore();
	}
});
