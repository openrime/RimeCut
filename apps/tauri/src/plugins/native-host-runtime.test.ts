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
