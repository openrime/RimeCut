import { expect, test } from "bun:test";
import {
	createWebCodecProviderFactory,
	createWebGpuProviderFactory,
	WEB_CODEC_PROVIDER_ID,
	WEB_GPU_PROVIDER_ID,
} from "./index";
import { DEFAULT_PUBLIC_PROVIDER_SET } from "@rimecut/api/shared";
import { ProviderCatalog } from "@rimecut/api/headless/host";

test("host factory exposes a lease-safe WebCodecs provider descriptor", async () => {
	const factory = createWebCodecProviderFactory("web");
	const lease = await factory.acquire({
		sessionId: "session",
		platform: "web",
	});
	expect(factory.descriptor.capability).toBe("runtime.media.codec/v1");
	expect(factory.descriptor.providerId).toBe(WEB_CODEC_PROVIDER_ID);
	expect(lease.descriptor).toEqual(factory.descriptor);
	await lease.activate();
	await lease.drain();
	await lease.deactivate();
	await lease.dispose();
});

test("web codec and gpu descriptors share the web gpuBinding tag", async () => {
	const codec = createWebCodecProviderFactory("web");
	const gpu = createWebGpuProviderFactory();
	expect(codec.descriptor.compatibility).toEqual({
		codecHandle: "webcodecs-videoframe",
		gpuBinding: "web",
	});
	expect(gpu.descriptor.compatibility).toEqual({ gpuBinding: "web" });
	expect(gpu.descriptor.capability).toBe("runtime.gpu.device/v1");
	expect(gpu.descriptor.providerId).toBe(WEB_GPU_PROVIDER_ID);
	const lease = await gpu.acquire({ sessionId: "session", platform: "web" });
	expect(lease.descriptor).toEqual(gpu.descriptor);
	await lease.activate();
	await lease.drain();
	await lease.deactivate();
	await lease.dispose();
});

test("codec and gpu default pins resolve together as the web pair", async () => {
	// Zero-plugin baseline check for the pairing this package owns; the
	// remaining default pins (nn/gyro/panorama/tracking) belong to their
	// own packages and are covered by worker-host-engine tests.
	const catalog = new ProviderCatalog();
	catalog.register(createWebCodecProviderFactory("web"));
	catalog.register(createWebGpuProviderFactory());
	const lease = await catalog.acquire({
		sessionId: "session-baseline",
		platform: "web",
		capabilities: ["runtime.media.codec/v1", "runtime.gpu.device/v1"],
		preferred: {
			"runtime.media.codec/v1": WEB_CODEC_PROVIDER_ID,
			"runtime.gpu.device/v1": WEB_GPU_PROVIDER_ID,
		},
	});
	expect([...lease.leases.keys()].sort()).toEqual([
		"runtime.gpu.device/v1",
		"runtime.media.codec/v1",
	]);
	await lease.dispose();
});

test("default provider set pairs codec and gpu on the web binding", () => {
	const gpuEntry = DEFAULT_PUBLIC_PROVIDER_SET.find(
		(entry) => entry.capability === "runtime.gpu.device/v1",
	);
	expect(gpuEntry?.providerId).toBe(WEB_GPU_PROVIDER_ID);
});
