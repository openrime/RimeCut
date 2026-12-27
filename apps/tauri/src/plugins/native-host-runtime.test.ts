import { nativeCompositor } from "../shims/native-compositor";
import { expect, spyOn, test } from "bun:test";
import type {
	CodecBackendExtension,
	CodecCapabilities,
	CodecVideoCacheService,
	DecodedFrame,
} from "@rimecut/api";
import {
	assertNativeOperationAvailable,
	createNativeHostFeature,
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
