import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import {
	resolveTrackingWasmAsset,
	TRACKING_RUNTIME_ASSETS,
} from "./tracking-assets";

test("tracking runtime resolves the staged WASM binary", async () => {
	const wasmUrl = resolveTrackingWasmAsset("dist/rimeflow_tracking_bg.wasm");

	expect(wasmUrl).toBe(TRACKING_RUNTIME_ASSETS.wasmAssetUrl);
	expect(wasmUrl).toEndWith(
		"/packages/plugin-tracking/dist/rimeflow_tracking_bg.wasm",
	);
	expect(await Bun.file(fileURLToPath(wasmUrl)).exists()).toBe(true);
});

test("tracking runtime rejects undeclared WASM assets", () => {
	expect(() => resolveTrackingWasmAsset("dist/unknown.wasm")).toThrow(
		"Unknown tracking asset",
	);
});
