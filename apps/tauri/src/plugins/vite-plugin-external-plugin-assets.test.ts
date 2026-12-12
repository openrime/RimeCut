import { expect, test } from "bun:test";
import path from "node:path";
import {
	configuredAssetRoots,
	isWithinAssetRoot,
} from "./vite-plugin-external-plugin-assets";

// Host-shaped absolute paths keep the list separator out of every entry, so
// the test exercises `path.delimiter` parsing on every runner platform.
const gyroRoot = path.resolve("fixtures", "plugins", "gyro", "dist");
const adaptiveRoot = path.resolve("fixtures", "plugins", "adaptive", "dist");
const otherRoot = path.resolve("fixtures", "plugins", "other", "dist");

test("declared asset roots include gyro and Adaptive directories only", () => {
	const env = {
		RIMECUT_PLUGIN_ASSET_DIRS: [gyroRoot, adaptiveRoot].join(path.delimiter),
	};
	const roots = configuredAssetRoots(env);
	expect(roots).toHaveLength(2);
	expect(isWithinAssetRoot(path.join(gyroRoot, "gyro.wasm"), roots)).toBe(true);
	expect(
		isWithinAssetRoot(
			path.join(adaptiveRoot, "pano_controlpts_wasm_bg.wasm"),
			roots,
		),
	).toBe(true);
	expect(isWithinAssetRoot(path.join(otherRoot, "private.wasm"), roots)).toBe(
		false,
	);
});

test("legacy single asset root remains supported", () => {
	const roots = configuredAssetRoots({
		RIMECUT_PLUGIN_ASSET_DIR: gyroRoot,
	});
	expect(isWithinAssetRoot(path.join(gyroRoot, "gyro.wasm"), roots)).toBe(true);
});
