import type { PixelMaskGenerationMetadata } from "@/lib/masks/types";
import type { PixelMaskAssetData } from "@/services/storage/types";
import { storageService } from "@/services/storage/service";
import { generateUUID } from "@/utils/id";

const R8_MIME_TYPE = "application/x-rimecut-r8" as const;
const PNG_MIME_TYPE = "image/png" as const;

type PixelMaskAssetListener = (asset: PixelMaskAsset) => void;

export interface PixelMaskAsset extends PixelMaskAssetData {
	projectId: string;
	data: Uint8Array;
}

export interface CreatePixelMaskAssetArgs {
	width: number;
	height: number;
	data: Uint8Array | ImageData;
	generation?: PixelMaskGenerationMetadata;
}

const pixelMaskAssetCache = new Map<string, PixelMaskAsset>();
const cachedAssetsById = new Map<string, PixelMaskAsset>();
const pendingLoads = new Map<string, Promise<PixelMaskAsset | null>>();
const listeners = new Set<PixelMaskAssetListener>();

function cacheKey({
	projectId,
	matteId,
}: {
	projectId: string;
	matteId: string;
}) {
	return `${projectId}:${matteId}`;
}

function getExpectedByteLength({
	width,
	height,
}: {
	width: number;
	height: number;
}) {
	if (
		!Number.isSafeInteger(width) ||
		!Number.isSafeInteger(height) ||
		width <= 0 ||
		height <= 0
	) {
		throw new Error("Pixel mask dimensions must be positive integers.");
	}
	const byteLength = width * height;
	if (!Number.isSafeInteger(byteLength)) {
		throw new Error("Pixel mask dimensions are too large.");
	}
	return byteLength;
}

function toR8({ width, height, data }: CreatePixelMaskAssetArgs): Uint8Array {
	const byteLength = getExpectedByteLength({ width, height });
	if (data instanceof Uint8Array) {
		if (data.byteLength !== byteLength) {
			throw new Error(
				`Pixel mask data has ${data.byteLength} bytes; expected ${byteLength}.`,
			);
		}
		return Uint8Array.from(data);
	}

	if (data.width !== width || data.height !== height) {
		throw new Error(
			`ImageData dimensions ${data.width}×${data.height} do not match ${width}×${height}.`,
		);
	}
	const r8 = new Uint8Array(byteLength);
	for (let index = 0; index < byteLength; index += 1) {
		r8[index] = data.data[index * 4 + 3] ?? 0;
	}
	return r8;
}

async function sha256Hex(data: Uint8Array): Promise<string> {
	const ownedBytes = Uint8Array.from(data);
	const digest = await crypto.subtle.digest("SHA-256", ownedBytes.buffer);
	return Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

async function createSnapshotFile({
	image,
	id,
	createdAt,
}: {
	image: ImageData;
	id: string;
	createdAt: number;
}): Promise<{ file: File; width: number; height: number }> {
	if (typeof document === "undefined") {
		throw new Error("Pixel mask snapshots can only be created in the editor.");
	}
	const source = document.createElement("canvas");
	source.width = image.width;
	source.height = image.height;
	const sourceContext = source.getContext("2d");
	if (!sourceContext)
		throw new Error("Could not create a pixel mask snapshot canvas.");
	sourceContext.putImageData(image, 0, 0);

	const { width, height } = image;
	const target = document.createElement("canvas");
	target.width = width;
	target.height = height;
	const targetContext = target.getContext("2d");
	if (!targetContext)
		throw new Error("Could not encode a pixel mask snapshot.");
	targetContext.drawImage(source, 0, 0, width, height);
	const blob = await new Promise<Blob>((resolve, reject) => {
		target.toBlob((value) => {
			if (value) resolve(value);
			else reject(new Error("Could not encode a pixel mask snapshot."));
		}, PNG_MIME_TYPE);
	});
	return {
		file: new File([blob], `${id}.png`, {
			type: PNG_MIME_TYPE,
			lastModified: createdAt,
		}),
		width,
		height,
	};
}

async function getActiveProjectId(): Promise<string> {
	// Static import would introduce a core ↔ renderer module cycle. This lookup
	// only runs on the interactive main thread; worker callers use projectId.
	const { EditorCore } = await import("@/core");
	return EditorCore.getInstance().project.getActive().metadata.id;
}

function cacheAsset(asset: PixelMaskAsset): PixelMaskAsset {
	pixelMaskAssetCache.set(
		cacheKey({ projectId: asset.projectId, matteId: asset.id }),
		asset,
	);
	cachedAssetsById.set(asset.id, asset);
	for (const listener of listeners) listener(asset);
	return asset;
}

function removeCachedAsset({
	projectId,
	matteId,
}: {
	projectId: string;
	matteId: string;
}) {
	const key = cacheKey({ projectId, matteId });
	const cached = pixelMaskAssetCache.get(key);
	pixelMaskAssetCache.delete(key);
	if (cachedAssetsById.get(matteId) === cached)
		cachedAssetsById.delete(matteId);
}

/**
 * Persist a project-scoped R8 alpha matte and return its stable id.
 *
 * The active project is captured before I/O and checked again before the id is
 * exposed, so a selection result cannot be attached after the user changes
 * projects while the OPFS write is in flight.
 */
export async function createPixelMaskAsset({
	width,
	height,
	data,
	generation,
}: CreatePixelMaskAssetArgs): Promise<string> {
	const projectId = await getActiveProjectId();
	const r8 = toR8({ width, height, data });
	const id = `pixelmask-${generateUUID()}`;
	const createdAt = Date.now();
	const bytes =
		r8.buffer instanceof ArrayBuffer
			? new Uint8Array(r8.buffer, r8.byteOffset, r8.byteLength)
			: Uint8Array.from(r8);
	const sha256 = await sha256Hex(bytes);
	const file = new File([bytes], `${id}.r8`, {
		type: R8_MIME_TYPE,
		lastModified: createdAt,
	});
	const metadata: PixelMaskAssetData = {
		id,
		width,
		height,
		byteLength: r8.byteLength,
		format: "r8",
		mimeType: R8_MIME_TYPE,
		createdAt,
		sha256,
		...(generation && { generation }),
	};

	await storageService.savePixelMaskAsset({
		projectId,
		pixelMaskAsset: metadata,
		file,
	});

	if ((await getActiveProjectId()) !== projectId) {
		await storageService.deletePixelMaskAsset({ projectId, id });
		throw new Error(
			"Active project changed while the pixel mask was being saved.",
		);
	}

	cacheAsset({ ...metadata, projectId, data: r8 });
	return id;
}

/**
 * Persist a worker-encoded PNG snapshot directly; the main thread never
 * rasterizes or re-encodes pixel data.
 */
export async function createPixelMaskSnapshotFromBlob(
	blob: Blob,
	width: number,
	height: number,
): Promise<string> {
	if (width <= 0 || height <= 0)
		throw new Error("Pixel mask snapshots need non-zero dimensions.");
	const projectId = await getActiveProjectId();
	const id = `pixelmask-snapshot-${generateUUID()}`;
	const createdAt = Date.now();
	const file = new File([blob], `${id}.png`, {
		type: PNG_MIME_TYPE,
		lastModified: createdAt,
	});
	const metadata: PixelMaskAssetData = {
		id,
		width,
		height,
		byteLength: file.size,
		format: "png",
		mimeType: PNG_MIME_TYPE,
		sha256: await sha256Hex(new Uint8Array(await file.arrayBuffer())),
		createdAt,
	};
	await storageService.savePixelMaskAsset({
		projectId,
		pixelMaskAsset: metadata,
		file,
	});
	if ((await getActiveProjectId()) !== projectId) {
		await storageService.deletePixelMaskAsset({ projectId, id });
		throw new Error(
			"Active project changed while the pixel mask snapshot was being saved.",
		);
	}
	return id;
}

/**
 * Persist the supplied PNG source snapshot for later pixelmask regeneration.
 * Snapshot ids are stored in generation.snapshot.assetId, never in render data.
 */
export async function createPixelMaskSnapshot(
	image: ImageData,
): Promise<string> {
	if (image.width <= 0 || image.height <= 0) {
		throw new Error("Pixel mask snapshots need non-zero dimensions.");
	}
	const projectId = await getActiveProjectId();
	const id = `pixelmask-snapshot-${generateUUID()}`;
	const createdAt = Date.now();
	const { file, width, height } = await createSnapshotFile({
		image,
		id,
		createdAt,
	});
	const metadata: PixelMaskAssetData = {
		id,
		width,
		height,
		byteLength: file.size,
		format: "png",
		mimeType: PNG_MIME_TYPE,
		sha256: await sha256Hex(new Uint8Array(await file.arrayBuffer())),
		createdAt,
	};
	await storageService.savePixelMaskAsset({
		projectId,
		pixelMaskAsset: metadata,
		file,
	});
	if ((await getActiveProjectId()) !== projectId) {
		await storageService.deletePixelMaskAsset({ projectId, id });
		throw new Error(
			"Active project changed while the pixel mask snapshot was being saved.",
		);
	}
	return id;
}

/** Remove only unpublished resources created by a cancelled/failed generation. */
export async function discardPixelMaskResource(
	projectId: string,
	id: string,
): Promise<void> {
	removeCachedAsset({ projectId, matteId: id });
	await storageService.deletePixelMaskAsset({ projectId, id });
}

export function getCachedPixelMaskAsset({
	projectId,
	matteId,
}: {
	projectId: string;
	matteId: string;
}): PixelMaskAsset | null {
	return pixelMaskAssetCache.get(cacheKey({ projectId, matteId })) ?? null;
}

/** The synchronous renderer lookup. Matte ids are UUID-based and project scoped. */
export function getCachedPixelMaskAssetById(
	matteId: string,
): PixelMaskAsset | null {
	return cachedAssetsById.get(matteId) ?? null;
}

export async function loadPixelMaskAsset({
	projectId,
	matteId,
}: {
	projectId: string;
	matteId: string;
}): Promise<PixelMaskAsset | null> {
	const key = cacheKey({ projectId, matteId });
	const cached = pixelMaskAssetCache.get(key);
	if (cached) return cached;
	const pending = pendingLoads.get(key);
	if (pending) return pending;

	const loading = (async () => {
		const persisted = await storageService.loadPixelMaskAsset({
			projectId,
			id: matteId,
		});
		if (!persisted) return null;
		const { metadata, file } = persisted;
		if (metadata.format !== "r8" || metadata.mimeType !== R8_MIME_TYPE) {
			throw new Error(`Unsupported pixel mask format for ${matteId}.`);
		}
		const expectedByteLength = getExpectedByteLength(metadata);
		if (
			metadata.byteLength !== expectedByteLength ||
			file.size !== expectedByteLength
		) {
			throw new Error(`Pixel mask ${matteId} is corrupt or incomplete.`);
		}
		const data = new Uint8Array(await file.arrayBuffer());
		if (data.byteLength !== expectedByteLength) {
			throw new Error(`Pixel mask ${matteId} could not be read completely.`);
		}
		if (!/^[a-f0-9]{64}$/i.test(metadata.sha256)) {
			throw new Error(`Pixel mask ${matteId} has invalid checksum metadata.`);
		}
		if ((await sha256Hex(data)) !== metadata.sha256.toLowerCase()) {
			throw new Error(`Pixel mask ${matteId} failed integrity verification.`);
		}
		return cacheAsset({ ...metadata, projectId, data });
	})().finally(() => pendingLoads.delete(key));
	pendingLoads.set(key, loading);
	return loading;
}

/** Load the current project's matte on demand for preview rendering. */
export async function restoreActivePixelMaskAsset({
	matteId,
}: {
	matteId: string;
}): Promise<PixelMaskAsset | null> {
	const projectId = await getActiveProjectId();
	const asset = await loadPixelMaskAsset({ projectId, matteId });
	if ((await getActiveProjectId()) !== projectId) {
		removeCachedAsset({ projectId, matteId });
		return null;
	}
	return asset;
}

/** Subscribe to successful cache fills so a neutral preview can be redrawn. */
export function onPixelMaskAssetReady(
	listener: PixelMaskAssetListener,
): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function clearPixelMaskAssetCache({
	projectId,
}: {
	projectId?: string;
} = {}) {
	for (const [key, asset] of pixelMaskAssetCache) {
		if (projectId !== undefined && asset.projectId !== projectId) continue;
		pixelMaskAssetCache.delete(key);
		if (cachedAssetsById.get(asset.id) === asset)
			cachedAssetsById.delete(asset.id);
	}
}
