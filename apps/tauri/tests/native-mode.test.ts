import { describe, expect, test } from "bun:test";
import { resolveNativeMode } from "../src/native-mode";

describe("native compositor selection", () => {
	test("keeps Windows on WASM unless the diagnostic path is explicit", () => {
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
		expect(
			resolveNativeMode({
				TAURI_ENV_PLATFORM: "windows",
				VITE_RIMECUT_PLUGIN_BUNDLE: "1",
				RIMECUT_NATIVE_COMPOSITOR: "1",
			}),
		).toEqual({
			useNativeDecode: false,
			useNativeCompositor: true,
			useNativeMediaPaths: true,
		});
	});

	test("preserves Apple plugin-bundle defaults and independent overrides", () => {
		expect(
			resolveNativeMode({
				TAURI_ENV_PLATFORM: "darwin",
				VITE_RIMECUT_PLUGIN_BUNDLE: "1",
			}),
		).toEqual({
			useNativeDecode: true,
			useNativeCompositor: true,
			useNativeMediaPaths: true,
		});
		expect(
			resolveNativeMode({
				TAURI_ENV_PLATFORM: "darwin",
				VITE_RIMECUT_PLUGIN_BUNDLE: "1",
				RIMECUT_NATIVE_COMPOSITOR: "0",
			}),
		).toEqual({
			useNativeDecode: true,
			useNativeCompositor: false,
			useNativeMediaPaths: true,
		});
	});

	test("treats missing bundles and unsupported values as the WASM fallback", () => {
		expect(resolveNativeMode({ TAURI_ENV_PLATFORM: "windows" })).toEqual({
			useNativeDecode: false,
			useNativeCompositor: false,
			useNativeMediaPaths: false,
		});
		expect(
			resolveNativeMode({
				TAURI_ENV_PLATFORM: "windows",
				RIMECUT_NATIVE_COMPOSITOR: "true",
				RIMECUT_NATIVE_DECODE: "true",
			}),
		).toEqual({
			useNativeDecode: false,
			useNativeCompositor: false,
			useNativeMediaPaths: false,
		});
	});
});
