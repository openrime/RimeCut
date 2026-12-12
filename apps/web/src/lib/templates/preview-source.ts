import type { TemplateDefinition, TemplateAsset } from "./types";
import type { MediaSource } from "@rimecut/api";
import type { MediaAsset } from "@/lib/media/types";
import { resolveTemplateAssetBlob } from "./asset-source";
import { TICKS_PER_SECOND } from "@/lib/wasm";

/** Hover-preview window: both the `<video>` path and the text-animation
 * canvas path loop over at most this many seconds, so all cards behave
 * identically regardless of template source. */
export const PREVIEW_WINDOW_SEC = 5;

/** Resolved preview video for one template, with its derived playback
 * window. `windowStartSec` aligns the loop point with the template's main
 * video element `trimStart` so preview content matches scene content. */
export interface TemplatePreviewVideo {
	url: string;
	windowStartSec: number;
}

type LoadMediaAsset = (
	projectId: string,
	id: string,
) => Promise<MediaAsset | null>;

/**
 * Pick the video asset a hover preview should play: the FIRST video element
 * on the main track whose mediaId resolves to a packaged non-placeholder
 * video asset; falls back to the first non-placeholder packaged video.
 * Longest-duration preference is deliberately NOT used — main-track order
 * is the scene author's stated visual priority.
 */
export function pickPrimaryVideoAsset({
	template,
}: {
	template: TemplateDefinition;
}): TemplateAsset | null {
	const packaged = new Map(
		template.assets
			.filter((asset) => asset.type === "video" && !asset.placeholder)
			.map((asset) => [asset.id, asset]),
	);
	if (packaged.size === 0) return null;

	for (const element of template.scene.tracks.main.elements) {
		if (element.type !== "video") continue;
		const asset = packaged.get(element.mediaId);
		if (asset) return asset;
	}

	return (
		template.assets.find(
			(asset) => asset.type === "video" && !asset.placeholder,
		) ?? null
	);
}

export function pickTemplateClipVideo({
	scene,
	mediaAssets,
	mediaOverrides = {},
}: {
	scene: TemplateDefinition["scene"];
	mediaAssets: readonly MediaAsset[];
	mediaOverrides?: Readonly<Record<string, string>>;
}): {
	element: Extract<
		TemplateDefinition["scene"]["tracks"]["main"]["elements"][number],
		{ type: "video" }
	>;
	asset: MediaAsset;
} | null {
	const assetsById = new Map(mediaAssets.map((asset) => [asset.id, asset]));
	for (const track of [scene.tracks.main, ...scene.tracks.overlay]) {
		if (track.type !== "video") continue;
		for (const element of track.elements) {
			if (element.type !== "video") continue;
			const asset = assetsById.get(
				mediaOverrides[element.id] ?? element.mediaId,
			);
			if (asset) return { element, asset };
		}
	}
	return null;
}

/** trimStart (MediaTime ticks, 120000/s) of the element that owns the
 * primary video asset, in seconds. 0 when the element is absent. */

export function previewWindowStartSec({
	template,
	asset,
}: {
	template: TemplateDefinition;
	asset: TemplateAsset;
}): number {
	for (const element of template.scene.tracks.main.elements) {
		if (element.type === "video" && element.mediaId === asset.id) {
			return Number(element.trimStart ?? 0) / TICKS_PER_SECOND;
		}
	}
	return 0;
}

const CACHE_MAX = 4;

interface CacheEntry {
	promise: Promise<TemplatePreviewVideo | null>;
	/** blob: URL minted by a resolved entry; revoked on eviction. */
	objectUrl: string | null;
}

const cache = new Map<string, CacheEntry>();

/**
 * Resolve a template's hover-preview video bytes to a blob URL, memoised per
 * template id (LRU, {@link CACHE_MAX} entries — hover hot-set locality is
 * strong, one hovered card at a time). Rejecting templates resolve to `null`
 * once and stay cached as "no preview" until eviction.
 *
 * `template.previewVideo` (explicit override, e.g. remote-curated preview)
 * wins over asset derivation.
 */
export function resolveTemplatePreviewVideo({
	template,
	loadMediaAsset,
	readBlob,
}: {
	template: TemplateDefinition;
	loadMediaAsset: LoadMediaAsset;
	readBlob?: (source: MediaSource) => Promise<Blob>;
}): Promise<TemplatePreviewVideo | null> {
	const hit = cache.get(template.id);
	if (hit) {
		// LRU bump.
		cache.delete(template.id);
		cache.set(template.id, hit);
		return hit.promise;
	}

	const promise = (async () => {
		if (template.previewVideo) {
			return { url: template.previewVideo, windowStartSec: 0 };
		}
		const asset = pickPrimaryVideoAsset({ template });
		if (!asset) return null;

		const blob = await resolveTemplateAssetBlob({
			asset,
			loadMediaAsset,
			readBlob,
		});
		if (!blob) return null;

		return {
			url: URL.createObjectURL(blob),
			windowStartSec: previewWindowStartSec({ template, asset }),
		};
	})().catch(() => null);

	const entry: CacheEntry = { promise, objectUrl: null };
	promise.then((preview) => {
		entry.objectUrl = preview?.url.startsWith("blob:") ? preview.url : null;
	});
	cache.set(template.id, entry);

	while (cache.size > CACHE_MAX) {
		const oldestKey = cache.keys().next().value;
		if (oldestKey === undefined) break;
		const oldest = cache.get(oldestKey);
		cache.delete(oldestKey);
		void oldest?.promise.then((preview) => {
			if (oldest.objectUrl) URL.revokeObjectURL(oldest.objectUrl);
			else if (preview?.url.startsWith("blob:"))
				URL.revokeObjectURL(preview.url);
		});
	}

	return promise;
}

/** Drop one template's cached preview (e.g. template deleted). */
export function evictTemplatePreview(templateId: string): void {
	const entry = cache.get(templateId);
	if (!entry) return;
	cache.delete(templateId);
	void entry.promise.then((preview) => {
		if (entry.objectUrl) URL.revokeObjectURL(entry.objectUrl);
		else if (preview?.url.startsWith("blob:")) URL.revokeObjectURL(preview.url);
	});
}

/**
 * A thumbnail that carries no real content: empty, or one of the generic
 * placeholder paths builtin/user templates historically shipped with.
 * Such thumbnails must be re-derived from the primary video, not treated
 * as user-supplied art.
 */
const PLACEHOLDER_THUMBNAILS = new Set(["/effects/template_thumb.webp"]);

export function isMissingTemplateThumbnail(
	thumbnail: string | undefined,
): boolean {
	return !thumbnail || PLACEHOLDER_THUMBNAILS.has(thumbnail);
}
