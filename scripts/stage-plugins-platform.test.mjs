import { describe, expect, it } from "bun:test";
import { assertPlatformArtifacts } from "./stage-plugins.mjs";

describe("frame backend artifact platform gate", () => {
	it("rejects Windows native artifacts on non-Windows targets", () => {
		for (const platform of ["macos", "ios", "android", "linux"]) {
			expect(() =>
				assertPlatformArtifacts(platform, [
					"dist/native/pano_controlpts_tauri.dll",
				]),
			).toThrow("non-Windows plugin staging");
		}
	});

	it("allows platform-native artifacts on their target", () => {
		expect(() =>
			assertPlatformArtifacts("windows", [
				"dist/native/pano_controlpts_tauri.dll",
			]),
		).not.toThrow();
		expect(() =>
			assertPlatformArtifacts("macos", ["dist/native/libnative_codec.dylib"]),
		).not.toThrow();
	});
});
