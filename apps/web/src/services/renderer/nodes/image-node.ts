import {
	VisualNode,
	type ResolvedVisualSourceNodeState,
	type VisualNodeParams,
} from "./visual-node";

export interface ImageNodeParams extends VisualNodeParams {
	url: string;
	maxSourceSize?: number;
}

export interface CachedImageSource {
	source: CanvasImageSource;
	width: number;
	height: number;
}

const imageSourceCache = new Map<string, Promise<CachedImageSource>>();
const imageSourceResolvedCache = new Map<string, CachedImageSource>();

const imageListeners = new Set<() => void>();
export function subscribeToImageLoads(listener: () => void): () => void {
	imageListeners.add(listener);
	return () => imageListeners.delete(listener);
}
function notifyImageLoad() {
	for (const listener of imageListeners) {
		listener();
	}
}

export function loadImageSource(
	url: string,
	maxSourceSize?: number,
): Promise<CachedImageSource> {
	const cacheKey = `${url}::${maxSourceSize ?? "full"}`;

	const cached = imageSourceCache.get(cacheKey);
	if (cached) return cached;

	const promise = (async (): Promise<CachedImageSource> => {
		if (typeof Image === "undefined") {
			const response = await fetch(url);
			if (!response.ok) throw new Error("Image load failed");
			const bitmap = await createImageBitmap(await response.blob());
			if (
				maxSourceSize &&
				(bitmap.width > maxSourceSize || bitmap.height > maxSourceSize)
			) {
				const scale = Math.min(
					maxSourceSize / bitmap.width,
					maxSourceSize / bitmap.height,
				);
				const width = Math.round(bitmap.width * scale);
				const height = Math.round(bitmap.height * scale);
				const canvas = new OffscreenCanvas(width, height);
				const context = canvas.getContext("2d");
				if (context) {
					context.drawImage(bitmap, 0, 0, width, height);
					bitmap.close();
					const result = { source: canvas, width, height };
					imageSourceResolvedCache.set(cacheKey, result);
					notifyImageLoad();
					return result;
				}
			}
			const result = {
				source: bitmap,
				width: bitmap.width,
				height: bitmap.height,
			};
			imageSourceResolvedCache.set(cacheKey, result);
			notifyImageLoad();
			return result;
		}

		const response = await fetch(url);
		if (!response.ok) throw new Error("Image load failed");
		const image = new Image();
		const objectUrl = URL.createObjectURL(await response.blob());
		const loaded = Promise.withResolvers<void>();
		try {
			image.onload = () => loaded.resolve();
			image.onerror = () => loaded.reject(new Error("Image load failed"));
			image.src = objectUrl;
			await loaded.promise;
		} finally {
			image.onload = null;
			image.onerror = null;
			URL.revokeObjectURL(objectUrl);
		}

		const naturalWidth = image.naturalWidth;
		const naturalHeight = image.naturalHeight;
		const exceedsLimit =
			maxSourceSize &&
			(naturalWidth > maxSourceSize || naturalHeight > maxSourceSize);

		if (exceedsLimit) {
			const scale = Math.min(
				maxSourceSize / naturalWidth,
				maxSourceSize / naturalHeight,
			);
			const scaledWidth = Math.round(naturalWidth * scale);
			const scaledHeight = Math.round(naturalHeight * scale);

			const offscreen = new OffscreenCanvas(scaledWidth, scaledHeight);
			const ctx = offscreen.getContext("2d");

			if (ctx) {
				ctx.drawImage(image, 0, 0, scaledWidth, scaledHeight);
				const result = {
					source: offscreen,
					width: scaledWidth,
					height: scaledHeight,
				};
				imageSourceResolvedCache.set(cacheKey, result);
				notifyImageLoad();
				return result;
			}
		}

		const result = {
			source: image,
			width: naturalWidth,
			height: naturalHeight,
		};
		imageSourceResolvedCache.set(cacheKey, result);
		notifyImageLoad();
		return result;
	})();

	imageSourceCache.set(cacheKey, promise);
	return promise;
}

export function loadImageSourceSync(
	url: string,
	maxSourceSize?: number,
): CachedImageSource | null {
	const cacheKey = `${url}::${maxSourceSize ?? "full"}`;
	const resolved = imageSourceResolvedCache.get(cacheKey);
	if (resolved) return resolved;
	loadImageSource(url, maxSourceSize);
	return null;
}

export class ImageNode extends VisualNode<
	ImageNodeParams,
	ResolvedVisualSourceNodeState
> {}
