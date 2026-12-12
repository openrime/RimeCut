import { describe, expect, it } from "bun:test";
import { resolveNativeMode, supportsNativeMediaPipelines } from "./native-mode";

describe("Windows premium media mode", () => {
	it("uses native paths without VideoToolbox pipelines", () => {
		expect(
			resolveNativeMode({
				TAURI_ENV_PLATFORM: "windows",
				VITE_RIMECUT_PLUGIN_BUNDLE: "1",
			}),
		).toEqual({
			useNativeDecode: false,
			useNativeCompositor: false,
			useNativeMediaPaths: true,
		});
		expect(supportsNativeMediaPipelines("windows")).toBe(false);
	});
});
