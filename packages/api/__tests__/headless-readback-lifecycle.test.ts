import { describe, expect, test } from "bun:test";
import { InProcessReadbackProvider } from "../src/headless/host";

describe("InProcessReadbackProvider", () => {
	test("allocates, maps and releases pixels without putting bytes in descriptor", async () => {
		const provider = new InProcessReadbackProvider(1024 * 1024);
		const buffer = await provider.request({
			handle: {
				frameId: "frame-1",
				ownerProviderId: "org.rimecut.web-codec",
				handleKind: "webgpu-texture",
				handleVersion: 1,
				width: 2,
				height: 2,
				ptsMicroseconds: 0,
				sampleIndex: 0,
				lifetimeToken: "life-1",
				compatibleCapabilities: ["render.compositor/v1"],
				gpuInterop: "webgpu",
			},
			format: "rgba8unorm",
		});
		expect(buffer.byteLength).toBe(16);
		expect(JSON.stringify(buffer)).not.toContain("pixels");
		expect(provider.map(buffer.bufferId)?.byteLength).toBe(16);
		provider.release(buffer.bufferId);
		expect(() => provider.map(buffer.bufferId)).toThrow();
	});
});
