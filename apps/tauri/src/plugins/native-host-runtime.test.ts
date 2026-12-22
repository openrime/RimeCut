import { nativeCompositor } from "../shims/native-compositor";
import { videoCache } from "../shims/native-video-cache";
import { expect, spyOn, test } from "bun:test";
import type { CodecCapabilities, CodecBackendExtension } from "@rimecut/api";
import {
	assertNativeOperationAvailable,
	createNativeHostFeature,
} from "./native-host-runtime";
import { NATIVE_CODEC_PROTOCOL_VERSION } from "../tauri/native-codec-protocol.generated";

const NATIVE_CAPABILITIES: CodecCapabilities = {
	protocolVersion: NATIVE_CODEC_PROTOCOL_VERSION,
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

test("decoder-only native capability rejects encode activation", () => {
	const capabilities = {
		...NATIVE_CAPABILITIES,
		encode: { ...NATIVE_CAPABILITIES.encode, available: false },
	};
	expect(() => assertNativeOperationAvailable(capabilities, "encode")).toThrow(
		"encode is unavailable for native codec provider",
	);
});

test("an older native codec protocol is rejected before decode activation", () => {
	const capabilities = {
		...NATIVE_CAPABILITIES,
		protocolVersion: NATIVE_CODEC_PROTOCOL_VERSION - 1,
	};
	expect(() => assertNativeOperationAvailable(capabilities, "decode")).toThrow(
		`native codec protocol ${NATIVE_CODEC_PROTOCOL_VERSION - 1} does not match host ${NATIVE_CODEC_PROTOCOL_VERSION}`,
	);
});

test("native backend releases its own texture store when Worker preview owns presentation", async () => {
	const events: string[] = [];
	const cache = spyOn(videoCache, "releaseAll").mockImplementation(async () => {
		events.push("cache");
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
		});
		const backend = feature.getProviders?.()[0]
			?.implementation as CodecBackendExtension;
		await backend.deactivate?.({ operation: "decode", epoch: 1 });
		expect(events).toEqual(["cache", "compositor"]);
		await backend.deactivate?.({ operation: "encode", epoch: 2 });
		expect(events).toEqual(["cache", "compositor"]);
	} finally {
		cache.mockRestore();
		compositor.mockRestore();
		active.mockRestore();
	}
});

test("refreshes pre-GPU-init Windows capabilities after decode activation attaches D3D11 interop", async () => {
	const nativePlugin = await import("../tauri/native-plugin");
	let gpuAttached = false;
	const statusSpy = spyOn(
		nativePlugin,
		"getNativePluginStatus",
	).mockResolvedValue({
		loaded: true,
		error: null,
	});
	const invokeSpy = spyOn(nativePlugin, "invokeNative").mockImplementation(
		async () =>
			({
				...NATIVE_CAPABILITIES,
				decode: {
					...NATIVE_CAPABILITIES.decode,
					gpuInterop: gpuAttached ? "d3d11" : "none",
					dualTrack: gpuAttached,
				},
			}) as never,
	);
	const resumeSpy = spyOn(videoCache, "resumeSessions").mockImplementation(
		() => {},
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
			id: "org.rimecut.native-windows",
			name: "Windows Native",
			providerId: "org.rimecut.native-windows",
		});
		const backend = feature.getProviders?.()[0]
			?.implementation as CodecBackendExtension;
		const before = await backend.capabilities();
		expect(before.decode.gpuInterop).toBe("none");
		expect(before.decode.dualTrack).toBe(false);
		await backend.activate?.({ operation: "decode", epoch: 1 });
		const after = await backend.capabilities();
		expect(after.decode.gpuInterop).toBe("d3d11");
		expect(after.decode.dualTrack).toBe(true);
	} finally {
		statusSpy.mockRestore();
		invokeSpy.mockRestore();
		resumeSpy.mockRestore();
		gpuSpy.mockRestore();
		transportSpy.mockRestore();
	}
});
