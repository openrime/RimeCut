import type { TScene, TimelineElement } from "@/lib/timeline/types";
import type { MediaAsset } from "@/lib/media/types";
import type { MediaSource } from "@rimecut/api";
import type { TemplateAsset } from "./types";

/** Media referenced by a scene, deduplicated by mediaId in encounter order. */
export interface TemplateMediaReference {
	id: string;
	/** Fallback display name (first referencing element) when the asset is unresolved. */
	name: string;
}

const DEFAULT_EMBED_THRESHOLD_BYTES = 2 * 1024 * 1024;

type LoadMediaAsset = (
	projectId: string,
	id: string,
) => Promise<MediaAsset | null>;

/**
 * Collect media references from every track (main/overlay/audio) plus nested
 * `template-clip` scenes, deduplicated by mediaId. Only upload audio carries a
 * local media asset; library audio resolves from its sourceUrl at use time.
 */
export function collectTemplateMedia(scene: TScene): TemplateMediaReference[] {
	const references: TemplateMediaReference[] = [];
	const seenIds = new Set<string>();
	const push = (reference: TemplateMediaReference) => {
		if (seenIds.has(reference.id)) return;
		seenIds.add(reference.id);
		references.push(reference);
	};

	const scanTracks = (tracks: Iterable<{ elements: TimelineElement[] }>) => {
		for (const track of tracks) {
			for (const element of track.elements) {
				scanElement(element);
			}
		}
	};

	const scanElement = (element: TimelineElement) => {
		if (element.type === "template-clip") {
			scanTracks([
				element.templateScene.tracks.main,
				...element.templateScene.tracks.overlay,
				...element.templateScene.tracks.audio,
			]);
			return;
		}

		if (element.type === "video" || element.type === "image") {
			push({ id: element.mediaId, name: element.name });
			return;
		}

		if (element.type === "audio" && element.sourceType === "upload") {
			push({ id: element.mediaId, name: element.name });
		}
	};

	scanTracks([
		scene.tracks.main,
		...scene.tracks.overlay,
		...scene.tracks.audio,
	]);
	return references;
}

/**
 * Resolve collected media references against project storage and build
 * template assets. Bytes come from either the browser File (web/OPFS media)
 * or the media input source adapter (native-path / app-container-path /
 * content-uri media stored by the Tauri host): small media is embedded as a
 * data URI, large media is referenced for later re-reads. Anything whose
 * bytes cannot be read becomes a placeholder entry so imports surface the
 * gap instead of silently dropping the reference.
 */
export async function extractAssets({
	scene,
	projectId,
	loadMediaAsset,
	readBlob = defaultReadBlob,
	embedThresholdBytes = DEFAULT_EMBED_THRESHOLD_BYTES,
}: {
	scene: TScene;
	projectId: string;
	loadMediaAsset: LoadMediaAsset;
	readBlob?: (source: MediaSource) => Promise<Blob>;
	embedThresholdBytes?: number;
}): Promise<TemplateAsset[]> {
	const references = collectTemplateMedia(scene);
	const assets: TemplateAsset[] = [];

	for (const reference of references) {
		const asset = await loadMediaAsset(projectId, reference.id);

		if (!asset) {
			assets.push({
				id: reference.id,
				type: "video",
				name: reference.name,
				placeholder: true,
			});
			continue;
		}

		// Native-side media (native-path etc.) has no File object. Reading its
		// bytes goes through a full-size protocol response on Tauri hosts —
		// for multi-GB sources that response is materialized host-side into
		// one memory stream and aborts the process (wry SHCreateMemStream's
		// u32 length). Bytes are only fetched for candidates small enough to
		// embed; large sources stay reference-only and export re-reads them
		// as ranged streams through `mediaInputSourceAdapter.create`.
		let blob: Blob | null = null;
		const declaredSize = asset.size ?? Number.MAX_SAFE_INTEGER;
		if (asset.source.kind === "file") {
			blob = asset.source.file;
		} else if (declaredSize <= embedThresholdBytes) {
			try {
				blob = await readBlob(asset.source);
			} catch {
				blob = null;
			}
		}

		const base = {
			id: reference.id,
			type: asset.type,
			name: asset.name,
			placeholder: false,
			size: blob?.size ?? asset.size,
			mimeType: blob?.type || `${asset.type}/octet-stream`,
			...(asset.panoramic && { panoramic: asset.panoramic }),
			...(asset.gyro && { gyro: asset.gyro }),
		};

		if (!blob) {
			// Bytes unavailable (too large to embed, or read failed): the
			// asset stays as a durable reference. `sourceProjectId` lets
			// export/import re-read ranged bytes from the origin project.
			assets.push({
				...base,
				...(asset.url && { url: asset.url }),
				sourceProjectId: projectId,
			});
			continue;
		}

		if (blob.size <= embedThresholdBytes) {
			assets.push({
				...base,
				embedded: await fileToDataUri(blob),
			});
		} else {
			assets.push({
				...base,
				// blob: URL survives only this session; sourceProjectId lets a
				// later session re-read the same bytes from the origin OPFS dir.
				...(asset.url && { url: asset.url }),
				sourceProjectId: projectId,
			});
		}
	}

	return assets;
}

async function defaultReadBlob(source: MediaSource): Promise<Blob> {
	const { mediaInputSourceAdapter } = await import("@/lib/media/input-source");
	return mediaInputSourceAdapter.readBlob(source);
}

async function fileToDataUri(blob: Blob): Promise<string> {
	const buffer = await blob.arrayBuffer();
	const bytes = new Uint8Array(buffer);
	let binary = "";
	const chunkSize = 0x8000;
	for (let i = 0; i < bytes.length; i += chunkSize) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
	}
	return `data:${blob.type || "application/octet-stream"};base64,${btoa(binary)}`;
}
