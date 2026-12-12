import { describe, expect, test } from "bun:test";
import { textureUploadPixelCounterName } from "./texture-upload-metrics";

describe("texture upload pixel metrics", () => {
	test("uses a stable counter for each uploaded texture kind", () => {
		expect(textureUploadPixelCounterName("external")).toBe(
			"textureUploadPixels.external",
		);
		expect(textureUploadPixelCounterName("rendered")).toBe(
			"textureUploadPixels.rendered",
		);
		expect(textureUploadPixelCounterName("video-frame")).toBe(
			"textureUploadPixels.videoFrame",
		);
	});
});
