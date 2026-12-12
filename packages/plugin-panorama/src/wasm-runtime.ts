import type { PluginAssetService } from "@rimecut/api";
import init, * as wasm from "../wasm/pkg/panorama_audio.js";

export type PanoramaWasmModule = typeof wasm;

let assets: PluginAssetService | null = null;
let modulePromise: Promise<PanoramaWasmModule> | null = null;

export function setPanoramaWasmAssetService(next: PluginAssetService): void {
	assets = next;
}

export function loadPanoramaWasm(): Promise<PanoramaWasmModule> {
	if (modulePromise) return modulePromise;
	modulePromise = (async () => {
		if (!assets) throw new Error("Panorama assets are not initialized");
		const binary = await assets.read("dist/panorama_audio_bg.wasm");
		await init({ module_or_path: binary });
		return wasm;
	})();
	return modulePromise;
}
