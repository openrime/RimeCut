import { resolveStickerId } from "@/lib/stickers";
import {
	VisualNode,
	type ResolvedVisualSourceNodeState,
	type VisualNodeParams,
} from "./visual-node";

export interface StickerNodeParams extends VisualNodeParams {
	stickerId: string;
	intrinsicWidth?: number;
	intrinsicHeight?: number;
}

export interface CachedStickerSource {
	source: CanvasImageSource;
	width: number;
	height: number;
}

const stickerSourceCache = new Map<string, Promise<CachedStickerSource>>();
const stickerSourceResolvedCache = new Map<string, CachedStickerSource>();

export function loadStickerSource({
	stickerId,
}: {
	stickerId: string;
}): Promise<CachedStickerSource> {
	const cached = stickerSourceCache.get(stickerId);
	if (cached) return cached;

	const promise = (async (): Promise<CachedStickerSource> => {
		const svgUrl = resolveStickerId({
			stickerId,
			options: { width: 200, height: 200 },
		});
		if (typeof Image === "undefined") {
			// Worker context: createImageBitmap cannot decode SVG blobs
			// (InvalidStateError on Chromium/WebView2), so consume the
			// pre-rasterized PNG siblings (scripts/generate-sticker-pngs.mjs).
			const pngUrl = svgUrl
				.replace(/\.svg$/, ".png")
				.replace(/\/([^/]+)$/, "/png/$1");
			const response = await fetch(pngUrl);
			if (!response.ok) {
				throw new Error(`Failed to load sticker: ${stickerId}`);
			}
			const bitmap = await createImageBitmap(await response.blob());
			const result = {
				source: bitmap,
				width: bitmap.width,
				height: bitmap.height,
			};
			stickerSourceResolvedCache.set(stickerId, result);
			return result;
		}

		const image = new Image();

		await new Promise<void>((resolve, reject) => {
			image.onload = () => resolve();
			image.onerror = () =>
				reject(new Error(`Failed to load sticker: ${stickerId}`));
			image.src = svgUrl;
		});

		const result = {
			source: image,
			width: image.naturalWidth,
			height: image.naturalHeight,
		};
		stickerSourceResolvedCache.set(stickerId, result);
		return result;
	})();

	stickerSourceCache.set(stickerId, promise);
	return promise;
}

export function loadStickerSourceSync({
	stickerId,
}: {
	stickerId: string;
}): CachedStickerSource | null {
	const resolved = stickerSourceResolvedCache.get(stickerId);
	if (resolved) return resolved;
	loadStickerSource({ stickerId });
	return null;
}

export class StickerNode extends VisualNode<
	StickerNodeParams,
	ResolvedVisualSourceNodeState
> {}
