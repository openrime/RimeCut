const TRACKING_WASM_ASSET_PATH =
	"../../../../../packages/plugin-tracking/dist/rimeflow_tracking_bg.wasm";

export const TRACKING_RUNTIME_ASSETS = {
	wasmAssetUrl: new URL(TRACKING_WASM_ASSET_PATH, import.meta.url).href,
	modelAssetUrl: "/models/yolov8n.onnx",
	ortWasmPaths: "/ort/",
} as const;

export function resolveTrackingWasmAsset(relativePath: string): string {
	if (relativePath !== "dist/rimeflow_tracking_bg.wasm") {
		throw new Error(`Unknown tracking asset: ${relativePath}`);
	}
	return TRACKING_RUNTIME_ASSETS.wasmAssetUrl;
}
