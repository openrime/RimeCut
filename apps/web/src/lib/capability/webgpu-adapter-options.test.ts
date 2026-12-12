import { expect, test } from "bun:test";
import { webGpuAdapterOptions } from "./webgpu-adapter-options";

test("Windows omits ignored WebGPU powerPreference", () => {
	expect(webGpuAdapterOptions("windows")).toEqual({});
});

test("other platforms retain high-performance preference", () => {
	expect(webGpuAdapterOptions("web")).toEqual({
		powerPreference: "high-performance",
	});
});
