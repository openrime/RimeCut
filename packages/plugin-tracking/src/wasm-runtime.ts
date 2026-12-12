import type { PluginAssetService } from "@rimecut/api";
import init, * as wasm from "../wasm/pkg/rimeflow_tracking.js";

export type TrackingWasmModule = typeof wasm;

let assets: PluginAssetService | null = null;
let modulePromise: Promise<TrackingWasmModule> | null = null;

export function setTrackingWasmAssetService(next: PluginAssetService): void {
	assets = next;
}

export function loadTrackingWasm(): Promise<TrackingWasmModule> {
	if (modulePromise) return modulePromise;
	modulePromise = (async () => {
		if (!assets) throw new Error("Tracking assets are not initialized");
		const binary = await assets.read("dist/rimeflow_tracking_bg.wasm");
		await init({ module_or_path: binary });
		return wasm;
	})();
	modulePromise.catch(() => {
		modulePromise = null;
	});
	return modulePromise;
}
