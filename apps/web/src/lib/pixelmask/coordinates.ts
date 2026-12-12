import type { ElementBounds } from "@/lib/preview/element-bounds";

export interface PixelMaskPixels {
	width: number;
	height: number;
	data: Uint8Array;
}

export function downsamplePreviewFrame(
	canvas: HTMLCanvasElement | OffscreenCanvas,
	maxSide = 1024,
): ImageData {
	if (
		!Number.isFinite(maxSide) ||
		maxSide < 1 ||
		canvas.width < 1 ||
		canvas.height < 1
	)
		throw new Error("Invalid preview image dimensions");
	const scale = Math.min(1, maxSide / Math.max(canvas.width, canvas.height));
	const width = Math.max(1, Math.round(canvas.width * scale));
	const height = Math.max(1, Math.round(canvas.height * scale));
	const target =
		typeof document !== "undefined"
			? document.createElement("canvas")
			: new OffscreenCanvas(width, height);
	target.width = width;
	target.height = height;
	const context = target.getContext("2d", { willReadFrequently: true }) as
		| CanvasRenderingContext2D
		| OffscreenCanvasRenderingContext2D
		| null;
	if (!context) throw new Error("Unable to read preview pixels");
	context.drawImage(canvas, 0, 0, width, height);
	return context.getImageData(0, 0, width, height);
}

/** Reproject the composed preview mask into the selected element's local rectangle. */
export function mapPreviewMaskToElement(
	mask: PixelMaskPixels,
	bounds: ElementBounds,
	canvasSize: { width: number; height: number },
	maxSide = 512,
): PixelMaskPixels {
	if (
		!Number.isInteger(mask.width) ||
		!Number.isInteger(mask.height) ||
		mask.width < 1 ||
		mask.height < 1 ||
		mask.data.length !== mask.width * mask.height
	)
		throw new Error("Invalid pixel mask dimensions");
	if (
		![canvasSize.width, canvasSize.height, maxSide].every(
			(value) => Number.isFinite(value) && value > 0,
		)
	)
		throw new Error("Invalid target image dimensions");
	if (
		![bounds.cx, bounds.cy, bounds.width, bounds.height, bounds.rotation].every(
			Number.isFinite,
		) ||
		Math.abs(bounds.width) < 1 ||
		Math.abs(bounds.height) < 1
	)
		throw new Error("The selected element has no visible area");
	const scale =
		maxSide / Math.max(Math.abs(bounds.width), Math.abs(bounds.height));
	const width = Math.max(
		1,
		Math.round(Math.abs(bounds.width) * Math.min(1, scale)),
	);
	const height = Math.max(
		1,
		Math.round(Math.abs(bounds.height) * Math.min(1, scale)),
	);
	const data = new Uint8Array(width * height);
	const angle = (bounds.rotation * Math.PI) / 180;
	const cos = Math.cos(angle);
	const sin = Math.sin(angle);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const lx = ((x + 0.5) / width - 0.5) * bounds.width;
			const ly = ((y + 0.5) / height - 0.5) * bounds.height;
			const px = bounds.cx + lx * cos - ly * sin;
			const py = bounds.cy + lx * sin + ly * cos;
			if (px < 0 || py < 0 || px >= canvasSize.width || py >= canvasSize.height)
				continue;
			const sx = Math.min(
				mask.width - 1,
				Math.floor((px / canvasSize.width) * mask.width),
			);
			const sy = Math.min(
				mask.height - 1,
				Math.floor((py / canvasSize.height) * mask.height),
			);
			data[y * width + x] = mask.data[sy * mask.width + sx];
		}
	}
	return { width, height, data };
}
