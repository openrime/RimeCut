import type { PreparedCanvasFrame } from "./canvas-renderer";
import { compositorHost } from "./compositor/compositor-host";

export const PROJECT_COVER_MAX_EDGE = 480;
const PROJECT_COVER_JPEG_QUALITY = 0.7;

export type ProjectCoverSize = Readonly<{ width: number; height: number }>;

export function getProjectCoverSize({
	width,
	height,
}: ProjectCoverSize): ProjectCoverSize {
	if (
		!Number.isFinite(width) ||
		!Number.isFinite(height) ||
		width <= 0 ||
		height <= 0
	) {
		throw new RangeError("Project cover source size must be positive");
	}
	const scale = Math.min(
		1,
		PROJECT_COVER_MAX_EDGE / width,
		PROJECT_COVER_MAX_EDGE / height,
	);
	return {
		width: Math.max(1, Math.round(width * scale)),
		height: Math.max(1, Math.round(height * scale)),
	};
}

/**
 * Captures a prepared full-scene frame into its own still target. The caller
 * supplies the web renderer so this workload never reads or writes the live
 * preview canvas/cache. `prepared` remains part of the contract to ensure all
 * layers, masks, effects and transitions are rendered rather than a thumbnail
 * or currently displayed preview surface being copied.
 */
export async function renderProjectCover({
	prepared,
}: {
	prepared: PreparedCanvasFrame;
}): Promise<string> {
	const targetSize = getProjectCoverSize({
		width: prepared.frame.width,
		height: prepared.frame.height,
	});
	const canvas = document.createElement("canvas");
	canvas.width = targetSize.width;
	canvas.height = targetSize.height;
	const independent = await compositorHost.renderIndependent(
		prepared.frame,
		prepared.textures,
	);
	if (!independent) {
		throw new Error("Independent project cover renderer is unavailable");
	}
	const context = canvas.getContext("2d");
	if (!context) throw new Error("Project cover canvas context unavailable");
	if (independent instanceof Uint8Array) {
		const expectedBytes = prepared.frame.width * prepared.frame.height * 4;
		if (independent.byteLength !== expectedBytes) {
			throw new Error(
				`Independent project cover returned ${independent.byteLength} bytes; expected ${expectedBytes}`,
			);
		}
		const sourceCanvas = document.createElement("canvas");
		sourceCanvas.width = prepared.frame.width;
		sourceCanvas.height = prepared.frame.height;
		const sourceContext = sourceCanvas.getContext("2d");
		if (!sourceContext) {
			throw new Error("Independent project cover source context unavailable");
		}
		sourceContext.putImageData(
			new ImageData(
				new Uint8ClampedArray(independent),
				prepared.frame.width,
				prepared.frame.height,
			),
			0,
			0,
		);
		context.drawImage(sourceCanvas, 0, 0, canvas.width, canvas.height);
	} else {
		context.drawImage(independent, 0, 0, canvas.width, canvas.height);
	}
	return canvas.toDataURL("image/jpeg", PROJECT_COVER_JPEG_QUALITY);
}
