import { alphaOutlineSegments } from "rimecut-wasm";
import { getCachedPixelMaskAssetById } from "@/lib/pixelmask/assets";
import type { PixelMaskAsset } from "@/lib/pixelmask/assets";
import type { ElementBounds } from "@/lib/preview/element-bounds";
import type {
	MaskDefinition,
	PixelMask,
	PixelMaskParams,
} from "@/lib/masks/types";

// Assets are immutable. Weak keys release derived geometry with the matte cache.
const outlines = new WeakMap<
	PixelMaskAsset,
	{
		segments: Float32Array;
		bounds?: ElementBounds;
		path?: string;
	}
>();

function getOutlinePath(asset: PixelMaskAsset, bounds: ElementBounds): string {
	let outline = outlines.get(asset);
	if (!outline) {
		outline = {
			segments: alphaOutlineSegments(asset.data, asset.width, asset.height),
		};
		outlines.set(asset, outline);
	}
	const previous = outline.bounds;
	if (
		previous &&
		previous.cx === bounds.cx &&
		previous.cy === bounds.cy &&
		previous.width === bounds.width &&
		previous.height === bounds.height &&
		previous.rotation === bounds.rotation
	)
		return outline.path ?? "";
	const angle = (bounds.rotation * Math.PI) / 180;
	const cos = Math.cos(angle);
	const sin = Math.sin(angle);
	const parts: string[] = [];
	for (let i = 0; i < outline.segments.length; i += 2) {
		const x = (outline.segments[i] - 0.5) * bounds.width;
		const y = (outline.segments[i + 1] - 0.5) * bounds.height;
		parts.push(
			`${i % 4 === 0 ? "M" : "L"}${bounds.cx + x * cos - y * sin} ${bounds.cy + x * sin + y * cos}`,
		);
	}
	outline.bounds = { ...bounds };
	outline.path = parts.join("");
	return outline.path;
}

function blurAlpha({
	data,
	width,
	height,
	radius,
}: {
	data: Uint8ClampedArray;
	width: number;
	height: number;
	radius: number;
}): void {
	if (radius <= 0) return;
	const alpha = new Uint8ClampedArray(width * height);
	const horizontal = new Uint8ClampedArray(width * height);
	for (let y = 0; y < height; y += 1) {
		let sum = 0;
		for (let x = -radius; x <= radius; x += 1) {
			const sampleX = Math.max(0, Math.min(width - 1, x));
			sum += data[(y * width + sampleX) * 4 + 3] ?? 0;
		}
		for (let x = 0; x < width; x += 1) {
			horizontal[y * width + x] = Math.round(sum / (radius * 2 + 1));
			const removeX = Math.max(0, Math.min(width - 1, x - radius));
			const addX = Math.max(0, Math.min(width - 1, x + radius + 1));
			sum +=
				(data[(y * width + addX) * 4 + 3] ?? 0) -
				(data[(y * width + removeX) * 4 + 3] ?? 0);
		}
	}
	for (let x = 0; x < width; x += 1) {
		let sum = 0;
		for (let y = -radius; y <= radius; y += 1) {
			const sampleY = Math.max(0, Math.min(height - 1, y));
			sum += horizontal[sampleY * width + x] ?? 0;
		}
		for (let y = 0; y < height; y += 1) {
			alpha[y * width + x] = Math.round(sum / (radius * 2 + 1));
			const removeY = Math.max(0, Math.min(height - 1, y - radius));
			const addY = Math.max(0, Math.min(height - 1, y + radius + 1));
			sum +=
				(horizontal[addY * width + x] ?? 0) -
				(horizontal[removeY * width + x] ?? 0);
		}
	}
	for (let index = 0; index < alpha.length; index += 1) {
		data[index * 4 + 3] = alpha[index] ?? 0;
	}
}

function createScratchCanvas({
	width,
	height,
}: {
	width: number;
	height: number;
}): HTMLCanvasElement | OffscreenCanvas {
	if (typeof OffscreenCanvas !== "undefined") {
		return new OffscreenCanvas(width, height);
	}
	if (typeof document !== "undefined") {
		const canvas = document.createElement("canvas");
		canvas.width = width;
		canvas.height = height;
		return canvas;
	}
	throw new Error("Pixel mask rendering requires a canvas implementation.");
}

export const pixelMaskDefinition: MaskDefinition<PixelMaskParams> = {
	type: "pixelmask",
	name: "mask.pixelmask",
	features: {
		hasPosition: false,
		hasRotation: false,
		sizeMode: "none",
	},
	params: [],
	baseParamMode: "feather",
	keyframable: false,
	interaction: {
		getInteraction({ params, bounds }) {
			const asset = getCachedPixelMaskAssetById(params.matteId);
			const pathData = asset ? getOutlinePath(asset, bounds) : "";
			return {
				handles: [],
				overlays: pathData
					? [
							{
								id: "pixelmask-outline",
								type: "canvas-path",
								coordinateSpace: "canvas",
								pathData,
							},
						]
					: [],
			};
		},
	},
	buildDefault(): Omit<PixelMask, "id"> {
		return {
			type: "pixelmask",
			params: {
				matteId: "",
				feather: 0,
				inverted: false,
				strokeColor: "#ffffff",
				strokeWidth: 0,
				strokeAlign: "center",
			},
		};
	},
	computeParamUpdate() {
		return {};
	},
	isActive(params) {
		// Do not construct a neutral mask texture before its persisted R8 bytes are
		// ready: an inverted neutral mask would otherwise hide the whole element.
		return getCachedPixelMaskAssetById(params.matteId) !== null;
	},
	renderer: {
		renderMaskHandlesFeather: true,
		renderMask({ resolvedParams, ctx, width, height, feather }) {
			const { matteId } = resolvedParams as PixelMaskParams;
			const asset = getCachedPixelMaskAssetById(matteId);
			if (!asset) return;

			const scratch = createScratchCanvas({
				width: asset.width,
				height: asset.height,
			});
			const scratchContext = scratch.getContext("2d") as
				| CanvasRenderingContext2D
				| OffscreenCanvasRenderingContext2D
				| null;
			if (!scratchContext) return;
			const image = scratchContext.createImageData(asset.width, asset.height);
			for (let index = 0; index < asset.data.length; index += 1) {
				const offset = index * 4;
				image.data[offset] = 255;
				image.data[offset + 1] = 255;
				image.data[offset + 2] = 255;
				image.data[offset + 3] = asset.data[index] ?? 0;
			}
			const outputScale = Math.max(width / asset.width, height / asset.height);
			blurAlpha({
				data: image.data,
				width: asset.width,
				height: asset.height,
				radius:
					Number.isFinite(outputScale) && outputScale > 0
						? Math.max(0, Math.round(feather / outputScale))
						: 0,
			});
			scratchContext.putImageData(image, 0, 0);
			// drawImage, unlike putImageData, honors the compositor's transform.
			ctx.drawImage(scratch, 0, 0, width, height);
		},
	},
};
