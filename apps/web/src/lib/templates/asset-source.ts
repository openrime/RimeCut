import type { TemplateAsset } from "./types";
import type { MediaSource } from "@rimecut/api";
import type { MediaAsset } from "@/lib/media/types";

type LoadMediaAsset = (
	projectId: string,
	id: string,
) => Promise<MediaAsset | null>;

const MAX_INLINE_BLOB_BYTES = 512 * 1024 * 1024;

async function readTemplateUrl(
	asset: TemplateAsset,
	signal?: AbortSignal,
): Promise<Blob | null> {
	if (!asset.url || (asset.size ?? 0) > MAX_INLINE_BLOB_BYTES) return null;
	try {
		return await readBoundedResponse(
			await fetch(asset.url, { signal }),
			signal,
		);
	} catch {
		signal?.throwIfAborted();
		return null;
	}
}

async function readBoundedResponse(
	response: Response,
	signal?: AbortSignal,
): Promise<Blob | null> {
	if (
		!response.ok ||
		!response.body ||
		Number(response.headers.get("content-length")) > MAX_INLINE_BLOB_BYTES
	) {
		await response.body?.cancel();
		return null;
	}
	const reader = response.body.getReader();
	const chunks: BlobPart[] = [];
	let bytes = 0;
	let complete = false;
	try {
		while (true) {
			signal?.throwIfAborted();
			const chunk = await reader.read();
			if (chunk.done) {
				complete = true;
				break;
			}
			bytes += chunk.value.byteLength;
			if (bytes > MAX_INLINE_BLOB_BYTES) return null;
			chunks.push(chunk.value);
		}
		signal?.throwIfAborted();
		return new Blob(chunks, {
			type: response.headers.get("content-type") ?? "",
		});
	} finally {
		if (!complete) await reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
}

/**
 * Resolve a template asset's bytes to a Blob for import/export.
 * Resolution order:
 *   1. `embedded` data URI — bytes travel with the template (small assets);
 *   2. `url` — still-valid display URL (same-session use);
 *   3. `sourceProjectId` — re-read the origin project's OPFS media file
 *      (cross-session fallback; the blob: url died with the previous page);
 *   4. `null` — asset is a placeholder or every source is gone. Callers must
 *      surface the failure (missing-media diagnostic), not skip silently.
 */
export async function resolveTemplateAssetBlob({
	asset,
	loadMediaAsset,
	readBlob = defaultReadBlob,
}: {
	asset: TemplateAsset;
	loadMediaAsset: LoadMediaAsset;
	readBlob?: (source: MediaSource) => Promise<Blob>;
}): Promise<Blob | null> {
	if (asset.placeholder) return null;

	if (asset.embedded) {
		return dataUriToBlob(asset.embedded);
	}

	// Full-body reads of multi-GB sources materialize a whole protocol
	// response host-side (Tauri custom protocols abort past 4 GiB). Blob
	// callers here are thumbnail/preview-sized consumers; large media must
	// stream ranged reads through `mediaInputSourceAdapter.create` instead.
	const urlBlob = await readTemplateUrl(asset);
	if (urlBlob) return urlBlob;

	if (
		asset.sourceProjectId &&
		asset.size !== undefined &&
		asset.size <= MAX_INLINE_BLOB_BYTES
	) {
		const mediaAsset = await loadMediaAsset(asset.sourceProjectId, asset.id);
		if (!mediaAsset) return null;
		if (mediaAsset.source.kind === "file") return mediaAsset.source.file;
		try {
			return await readBlob(mediaAsset.source);
		} catch {
			return null;
		}
	}

	return null;
}

export async function resolveTemplateVideoSamplingAsset({
	asset,
	loadMediaAsset,
	signal,
}: {
	asset: TemplateAsset;
	loadMediaAsset: LoadMediaAsset;
	signal: AbortSignal;
}): Promise<MediaAsset | null> {
	if (asset.placeholder || asset.type !== "video") return null;
	signal.throwIfAborted();
	// Preserve the native/OPFS source for stored media, including large clips.
	if (!asset.embedded && asset.sourceProjectId) {
		const stored = await loadMediaAsset(asset.sourceProjectId, asset.id);
		signal.throwIfAborted();
		if (stored)
			return {
				...stored,
				panoramic: asset.panoramic ?? stored.panoramic,
				gyro: asset.gyro ?? stored.gyro,
			};
	}
	const blob = asset.embedded
		? dataUriToBlob(asset.embedded)
		: await readTemplateUrl(asset, signal);
	signal.throwIfAborted();
	if (!blob) return null;
	const file = new File([blob], asset.name, {
		type: asset.mimeType || blob.type || "video/mp4",
	});
	return {
		id: asset.id,
		name: asset.name,
		type: "video",
		size: file.size,
		lastModified: file.lastModified,
		source: { kind: "file", file },
		panoramic: asset.panoramic,
		gyro: asset.gyro,
	};
}

async function defaultReadBlob(source: MediaSource): Promise<Blob> {
	const { mediaInputSourceAdapter } = await import("@/lib/media/input-source");
	return mediaInputSourceAdapter.readBlob(source);
}

export function dataUriToBlob(dataUri: string): Blob {
	const match = /^data:([^;,]*)(;base64)?,([\s\S]*)$/.exec(dataUri);
	if (!match) {
		throw new Error("Malformed embedded data URI");
	}
	const [, mimeType, , payload] = match;
	if (!match[2]) {
		return new Blob([decodeURIComponent(payload)], { type: mimeType });
	}
	const binary = atob(payload);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return new Blob([bytes], { type: mimeType });
}
