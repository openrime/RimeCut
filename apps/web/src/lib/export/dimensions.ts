import { resolveExportDimensionsJson } from "rimecut-wasm";

export interface ExportDimensionsParams {
	readonly resolutionHeight: number;
	readonly renderWidth: number;
	readonly renderHeight: number;
}

export interface ExportDimensions {
	readonly width: number;
	readonly height: number;
}

interface ExportDimensionsResponse {
	width?: number;
	height?: number;
	error?: string;
}

/**
 * Resolve even-aligned export dimensions for a resolution preset and canvas
 * aspect ratio.
 *
 * The policy lives only in `rust/crates/rimecut-timeline/src/export_plan.rs`
 * and is shared by Web export, native export and the export dialog: canvases
 * wider than 16:9 (such as 2:1 panoramic) anchor the standard 16:9 width
 * (`1280/1920/2560/3840/7680`) and divide by the canvas aspect ratio so 4K 2:1
 * resolves to `3840x1920` and 8K 2:1 resolves to `7680x3840`.
 */
export function calculateExportDimensions({
	resolutionHeight,
	renderWidth,
	renderHeight,
}: ExportDimensionsParams): ExportDimensions {
	const response = JSON.parse(
		resolveExportDimensionsJson(
			JSON.stringify({ resolutionHeight, renderWidth, renderHeight }),
		),
	) as ExportDimensionsResponse;
	if (
		typeof response.width !== "number" ||
		typeof response.height !== "number"
	) {
		throw new Error(
			response.error ?? "rimecut-wasm rejected the export dimensions request",
		);
	}
	return { width: response.width, height: response.height };
}
