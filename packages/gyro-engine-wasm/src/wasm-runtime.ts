import type { PluginAssetService } from "@rimecut/api";
import init, * as wasm from "../wasm/pkg/gyro_stabilizer.js";

export type GyroWasmModule = typeof wasm;

let assets: PluginAssetService | null = null;
let modulePromise: Promise<GyroWasmModule> | null = null;

export function setGyroWasmAssetService(next: PluginAssetService): void {
	assets = next;
}

export function loadGyroWasm(): Promise<GyroWasmModule> {
	if (modulePromise) return modulePromise;
	modulePromise = (async () => {
		if (assets) {
			const binary = await assets.read("dist/gyro_stabilizer_bg.wasm");
			await init({ module_or_path: binary });
		} else {
			const binary = new URL(
				"../wasm/pkg/gyro_stabilizer_bg.wasm",
				import.meta.url,
			);
			// Next emits root-relative asset URLs; blob-backed Workers need an absolute URL.
			const origin = globalThis.location?.origin;
			const url = new URL(
				String(binary),
				origin && origin !== "null" ? `${origin}/` : import.meta.url,
			);
			await init({ module_or_path: url });
		}
		return wasm;
	})();
	modulePromise.catch(() => {
		modulePromise = null;
	});
	return modulePromise;
}
