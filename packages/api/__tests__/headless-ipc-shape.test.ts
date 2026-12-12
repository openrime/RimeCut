import { describe, expect, test } from "bun:test";
import type {
	ExportResult,
	OpaqueFrameHandle,
	SharedFrameBuffer,
} from "@rimecut/api/headless";

describe("IPC GPU handle contract", () => {
	test("opaque frame and shared-buffer descriptors contain no callable release fields", () => {
		const frame: OpaqueFrameHandle = {
			frameId: "f1",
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
		};
		const buffer: SharedFrameBuffer = {
			bufferId: "b1",
			format: "rgba8unorm",
			width: 2,
			height: 2,
			strideBytes: 8,
			byteLength: 16,
			transport: { kind: "webgpu-buffer", bufferKey: "buf-1" },
		};
		expect(Object.values(frame).some((v) => typeof v === "function")).toBe(
			false,
		);
		expect(Object.values(buffer).some((v) => typeof v === "function")).toBe(
			false,
		);
		expect(JSON.stringify({ frame, buffer })).not.toContain("pixels");
	});

	test("export results contain only destination metadata", () => {
		const result: ExportResult = {
			jobId: "job-1",
			status: "succeeded",
			output: {
				destination: {
					mediaId: "out",
					kind: "native-path",
					locator: "/tmp/out.mp4",
				},
				mimeType: "video/mp4",
				byteLength: 1024,
				providerId: "org.rimecut.native-windows",
			},
		};
		const encoded = JSON.stringify(result);
		expect(encoded).not.toContain("pixels");
		expect(encoded).not.toContain("data:video/");
		expect(
			Object.values(result.output ?? {}).some(
				(value) => typeof value === "function",
			),
		).toBe(false);
	});
});
