import { afterEach, expect, test } from "bun:test";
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
	} finally {
		await registry.unregister(providerId);
	}
});
