import type {
	FrameDescriptor,
	TextureUploadDescriptor,
	LayerDescriptor,
} from "@/services/renderer/compositor/types";
import { createOffscreenCanvas } from "@/services/renderer/canvas-utils";

export type PortableTextureRecipe =
	| {
			readonly id: string;
			readonly width: number;
			readonly height: number;
			readonly kind: "native-texture" | "asset-path" | "solid-color";
			readonly textureId?: string;
			readonly path?: string;
			readonly color?: string;
	  }
	| {
			readonly id: string;
			readonly kind: "lut3d";
			readonly data: readonly number[];
			readonly contentHash: string;
	  }
	| ({
			readonly id: string;
			readonly width: number;
			readonly height: number;
			readonly fontBytes?: readonly number[];
	  } & Extract<
			NonNullable<
				Extract<TextureUploadDescriptor, { kind: "rendered" }>["recipe"]
			>,
			{
				kind:
					| "text"
					| "linear-gradient"
					| "mask-shape"
					| "graphic"
					| "css-background";
			}
	  >);

export interface PortablePreparedFrame {
	readonly frame: FrameDescriptor;
	readonly textures: readonly PortableTextureRecipe[];
}

/** Data-only recipes (`null` when the texture's pixels only exist on the host). */
function portableTextureRecipeFor(
	texture: TextureUploadDescriptor,
): PortableTextureRecipe | null {
	if (texture.kind === "native-texture") {
		return {
			id: texture.id,
			kind: "native-texture",
			textureId: texture.textureId,
			width: texture.width,
			height: texture.height,
		};
	}
	if (texture.kind === "external" && texture.assetPath) {
		return {
			id: texture.id,
			kind: "asset-path",
			path: decodeURIComponent(
				texture.assetPath
					.replace(/^asset:\/\/localhost/, "")
					.replace(/^asset:\/\//, ""),
			),
			width: texture.width,
			height: texture.height,
		};
	}
	if (texture.kind === "rendered" && texture.recipe) {
		if (
			texture.recipe.kind === "mask-shape" &&
			(texture.recipe.shape === "pixelmask" ||
				(typeof texture.recipe.matteTextureId === "string" &&
					texture.recipe.matteTextureId.length > 0))
		) {
			return null;
		}
		if (texture.recipe.kind === "solid-color") {
			return {
				id: texture.id,
				kind: "solid-color",
				color: texture.recipe.color,
				width: texture.width,
				height: texture.height,
			};
		}
		return {
			id: texture.id,
			width: texture.width,
			height: texture.height,
			...texture.recipe,
		};
	}
	return null;
}

export function toPortablePreparedFrame(
	frame: FrameDescriptor,
	textures: readonly TextureUploadDescriptor[],
): PortablePreparedFrame {
	const textureAliases = new Map<string, string>();
	const portable = textures.map((texture): PortableTextureRecipe => {
		const recipe = portableTextureRecipeFor(texture);
		if (recipe) {
			if (recipe.kind === "native-texture" && recipe.textureId)
				textureAliases.set(recipe.id, recipe.textureId);
			return recipe;
		}
		if (texture.kind === "lut3d") {
			return {
				id: texture.id,
				kind: "lut3d",
				data: Array.from(texture.data),
				contentHash: texture.contentHash,
			};
		}
		if (texture.kind === "native-texture") {
			textureAliases.set(texture.id, texture.textureId);
			return {
				id: texture.id,
				kind: "native-texture",
				textureId: texture.textureId,
				width: texture.width,
				height: texture.height,
			};
		}
		if (texture.kind === "external" && texture.assetPath) {
			return {
				id: texture.id,
				kind: "asset-path",
				path: decodeURIComponent(
					texture.assetPath
						.replace(/^asset:\/\/localhost/, "")
						.replace(/^asset:\/\//, ""),
				),
				width: texture.width,
				height: texture.height,
			};
		}
		if (texture.kind === "rendered" && texture.recipe) {
			if (texture.recipe.kind === "solid-color") {
				return {
					id: texture.id,
					kind: "solid-color",
					color: texture.recipe.color,
					width: texture.width,
					height: texture.height,
				};
			}
			return {
				id: texture.id,
				width: texture.width,
				height: texture.height,
				...texture.recipe,
			};
		}
		throw new Error(
			`Texture ${texture.id} requires pixel extraction and cannot cross Tauri IPC`,
		);
	});
	const rewritten = structuredClone(frame);
	const rewriteLayer = (layer: LayerDescriptor): void => {
		layer.textureId = textureAliases.get(layer.textureId) ?? layer.textureId;
		for (const mask of layer.masks ?? [])
			mask.textureId = textureAliases.get(mask.textureId) ?? mask.textureId;
		for (const pass of [
			...(layer.preTransformPasses ?? []),
			...layer.effectPassGroups.flat(),
		]) {
			if (pass.lut3dAssetId)
				pass.lut3dAssetId =
					textureAliases.get(pass.lut3dAssetId) ?? pass.lut3dAssetId;
			if (pass.auxTextureId)
				pass.auxTextureId =
					textureAliases.get(pass.auxTextureId) ?? pass.auxTextureId;
		}
		if (layer.globe) rewriteLayer(layer.globe.source);
	};
	for (const item of rewritten.items) {
		if (item.type === "layer") rewriteLayer(item);
		else if (item.type === "sceneEffect") {
			for (const mask of item.masks ?? [])
				mask.textureId = textureAliases.get(mask.textureId) ?? mask.textureId;
		} else if (item.type === "transition") {
			rewriteLayer(item.layerA);
			rewriteLayer(item.layerB);
		}
	}
	return { frame: rewritten, textures: portable };
}

/**
 * One materialized bitmap crossing the explicit CPU -> native upload boundary.
 * The RGBA payload is never part of the render payload: only the returned
 * native texture id is serialized.
 */
export interface PortableTextureUploadRequest {
	/** Session/scope that owns the uploaded texture. */
	readonly scope: string;
	/** Host texture-store id the frame will reference after the upload. */
	readonly textureId: string;
	readonly width: number;
	readonly height: number;
	readonly rgba: Uint8Array;
	/**
	 * Source handle for host-owned bitmaps (external/video/placeholder).
	 * Uploaders may cache by identity; never serialized.
	 */
	readonly source?: CanvasImageSource;
	/**
	 * Stable key while the pixels are unchanged (`null` when a bitmap is
	 * expected to change every frame, e.g. video frames without a hash).
	 */
	readonly cacheKey: string | null;
}

export interface PortableTextureUploadResult {
	readonly textureId: string;
	/** False when the uploader reused an existing texture for the same bytes. */
	readonly created: boolean;
	/** False when a cached texture already held these pixels. */
	readonly uploaded: boolean;
}

export interface PortableTextureUploader {
	upload(
		request: PortableTextureUploadRequest,
	): Promise<PortableTextureUploadResult>;
	/** Releases a texture this uploader created for a failed frame. */
	release(textureId: string): Promise<void>;
	/**
	 * Marks the scope's live texture set after a frame is prepared and
	 * releases uploads that frame superseded. Runs before the render call, so
	 * a retained composited frame is never invalidated.
	 */
	finalize?(scope: string, activeTextureIds: readonly string[]): Promise<void>;
	/** Releases every upload this scope still owns (Session disposal). */
	disposeScope?(scope: string): Promise<void>;
}

/** Platform sink: the Tauri relay or the main-thread invoke boundary. */
export interface PortableTextureSink {
	upload(
		scope: string,
		textureId: string,
		width: number,
		height: number,
		rgba: Uint8Array,
	): Promise<void>;
	release?(textureId: string): Promise<void>;
}

export interface PortableMaterializeReport {
	readonly uploads: number;
	readonly reused: number;
	readonly bytes: number;
	readonly durationMs: number;
}

export interface PortableFrameMaterializeOptions {
	/**
	 * Native upload boundary. Without it only data-only recipes can cross
	 * (the previous synchronous behavior).
	 */
	readonly uploader?: PortableTextureUploader;
	/** Session-scoped prefix that keeps texture ids from colliding. */
	readonly namespace?: string;
	readonly report?: (report: PortableMaterializeReport) => void;
}

/**
 * Uploads host-only bitmap textures through the injected native boundary and
 * returns the same portable payload shape as `toPortablePreparedFrame`.
 *
 * Reuse rules: content-hashed textures (gauges, rasterized recipes) are
 * uploaded once per hash; source-identity bitmaps (stickers, nested scene
 * snapshots) are reused while the same source object is returned; bitmaps
 * without either signal are re-uploaded each frame into their stable id.
 */
export async function materializePortablePreparedFrame(
	frame: FrameDescriptor,
	textures: readonly TextureUploadDescriptor[],
	options: PortableFrameMaterializeOptions = {},
): Promise<PortablePreparedFrame> {
	const uploader = options.uploader;
	if (!uploader) return toPortablePreparedFrame(frame, textures);
	const namespace = options.namespace ?? "portable";
	const replacements = new Map<string, TextureUploadDescriptor>();
	const created: string[] = [];
	const active: string[] = [];
	const startedAt = now();
	let uploads = 0;
	let reused = 0;
	let bytes = 0;
	try {
		for (const texture of textures) {
			if (portableTextureRecipeFor(texture)) continue;
			// LUT payloads carry no pixel dimensions: they cross as recipe data.
			if (texture.kind === "lut3d") continue;
			const width = texture.width;
			const height = texture.height;
			if (
				!Number.isInteger(width) ||
				!Number.isInteger(height) ||
				width <= 0 ||
				height <= 0
			)
				throw new Error(
					`Texture ${texture.id} has invalid upload dimensions ${width}x${height}`,
				);
			const pixels = rasterizeTexturePixels(texture, width, height);
			const request: PortableTextureUploadRequest = {
				scope: namespace,
				textureId: portableUploadTextureId(
					namespace,
					texture,
					pixels.contentHash,
				),
				width,
				height,
				rgba: pixels.rgba,
				source: pixels.source,
				cacheKey: pixels.contentHash
					? `hash:${pixels.contentHash}|${width}x${height}`
					: null,
			};
			// Capture before the upload: a transferable sink detaches the view.
			const pixelBytes = pixels.rgba.byteLength;
			const result = await uploader.upload(request);
			if (result.created) created.push(result.textureId);
			if (result.uploaded) {
				uploads++;
				bytes += pixelBytes;
			} else reused++;
			active.push(result.textureId);
			replacements.set(texture.id, {
				kind: "native-texture",
				id: texture.id,
				textureId: result.textureId,
				width,
				height,
			});
		}
		const prepared = toPortablePreparedFrame(
			frame,
			textures.map((texture) => replacements.get(texture.id) ?? texture),
		);
		// Superseded content-hashed ids disappear from this frame; release them
		// before the next render so uploads never accumulate per tick.
		if (uploader.finalize)
			await uploader.finalize(namespace, active).catch(() => undefined);
		options.report?.({
			uploads,
			reused,
			bytes,
			durationMs: now() - startedAt,
		});
		return prepared;
	} catch (error) {
		// A failed frame must not strand new GPU textures; previously retained
		// textures stay valid for the last successfully presented frame.
		for (const textureId of created)
			await uploader.release(textureId).catch(() => undefined);
		throw error;
	}
}

/**
 * Cache-aware uploader over a platform sink. The helper stays stateless so
 * data-only callers keep using `toPortablePreparedFrame`; reuse and ownership
 * live with the host boundary that actually owns the textures.
 */
export function createPortableTextureUploader(
	sink: PortableTextureSink,
): PortableTextureUploader {
	const uploaded = new Map<
		string,
		{ readonly cacheKey: string | null; readonly scope: string }
	>();
	const activeByScope = new Map<string, Set<string>>();
	const sourceKeys = new WeakMap<object, string>();
	let nextSourceKey = 0;
	const drop = async (textureId: string): Promise<void> => {
		const entry = uploaded.get(textureId);
		if (!entry) return;
		uploaded.delete(textureId);
		activeByScope.get(entry.scope)?.delete(textureId);
		await sink.release?.(textureId);
	};
	return {
		async upload(request) {
			let cacheKey = request.cacheKey;
			const source = request.source as object | undefined;
			if (cacheKey === null && source && typeof source === "object") {
				let sourceKey = sourceKeys.get(source);
				if (!sourceKey) {
					sourceKey = `source:${++nextSourceKey}`;
					sourceKeys.set(source, sourceKey);
				}
				cacheKey = `${sourceKey}|${request.width}x${request.height}`;
			}
			const previous = uploaded.get(request.textureId);
			if (
				previous &&
				previous.scope === request.scope &&
				previous.cacheKey !== null &&
				previous.cacheKey === cacheKey
			)
				return {
					textureId: request.textureId,
					created: false,
					uploaded: false,
				};
			await sink.upload(
				request.scope,
				request.textureId,
				request.width,
				request.height,
				request.rgba,
			);
			uploaded.set(request.textureId, { cacheKey, scope: request.scope });
			return {
				textureId: request.textureId,
				created: previous === undefined,
				uploaded: true,
			};
		},
		async release(textureId) {
			await drop(textureId);
		},
		async finalize(scope, activeTextureIds) {
			const next = new Set(activeTextureIds);
			const previous = activeByScope.get(scope);
			activeByScope.set(scope, next);
			if (!previous) return;
			const stale = [...previous].filter(
				(textureId) => !next.has(textureId) && uploaded.has(textureId),
			);
			await Promise.all(
				stale.map((textureId) => drop(textureId).catch(() => undefined)),
			);
		},
		async disposeScope(scope) {
			const active = activeByScope.get(scope);
			activeByScope.delete(scope);
			if (!active) return;
			await Promise.all(
				[...active].map((textureId) => drop(textureId).catch(() => undefined)),
			);
		},
	};
}

/**
 * Throttled boundary diagnostic: the explicit CPU -> native upload path is
 * otherwise invisible in telemetry, and per-frame logging would flood it.
 */
export function createPortableUploadReporter(
	log: (
		message: string,
		sample: PortableMaterializeReport & { frames: number },
	) => void = (message, sample) => console.info(message, sample),
): (report: PortableMaterializeReport) => void {
	let frames = 0;
	let uploads = 0;
	let bytes = 0;
	let lastLog = 0;
	return (report) => {
		frames++;
		uploads += report.uploads;
		bytes += report.bytes;
		if (report.uploads === 0) return;
		const current = now();
		if (lastLog !== 0 && current - lastLog < 10_000) return;
		lastLog = current;
		log("[headless] CPU→native portable texture upload boundary", {
			...report,
			frames,
			uploads,
			bytes,
		});
	};
}

function rasterizeTexturePixels(
	texture: TextureUploadDescriptor,
	width: number,
	height: number,
): {
	readonly rgba: Uint8Array;
	readonly contentHash?: string;
	readonly source?: CanvasImageSource;
} {
	const canvas = createOffscreenCanvas({ width, height });
	const context = canvas.getContext("2d") as
		| CanvasRenderingContext2D
		| OffscreenCanvasRenderingContext2D
		| null;
	if (!context)
		throw new Error(
			`Texture ${texture.id} has no 2D context for pixel extraction`,
		);
	context.clearRect(0, 0, width, height);
	if (texture.kind === "rendered") {
		texture.draw(context);
		const image = context.getImageData(0, 0, width, height);
		return {
			rgba: new Uint8Array(
				image.data.buffer,
				image.data.byteOffset,
				image.data.byteLength,
			),
			contentHash: texture.contentHash,
		};
	}
	if (
		texture.kind !== "external" &&
		texture.kind !== "video-frame" &&
		texture.kind !== "placeholder"
	) {
		throw new Error(`Texture ${texture.id} cannot be extracted as pixels`);
	}
	context.drawImage(texture.source, 0, 0, width, height);
	const image = context.getImageData(0, 0, width, height);
	return {
		rgba: new Uint8Array(
			image.data.buffer,
			image.data.byteOffset,
			image.data.byteLength,
		),
		contentHash: texture.kind === "external" ? texture.contentHash : undefined,
		source: texture.source,
	};
}

function portableUploadTextureId(
	namespace: string,
	texture: TextureUploadDescriptor,
	contentHash: string | undefined,
): string {
	const base = `${namespace}:${texture.id}`;
	if (!contentHash) return base;
	return `${base}:${digest(contentHash)}`;
}

function digest(value: string): string {
	let hash = 0x811c9dc5;
	for (let index = 0; index < value.length; index++) {
		hash ^= value.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, "0");
}

function now(): number {
	return typeof performance !== "undefined" ? performance.now() : Date.now();
}
