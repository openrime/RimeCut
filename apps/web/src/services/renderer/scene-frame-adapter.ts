import {
	buildSceneFrameJson,
	resolveSceneFrameMetadataJson,
} from "rimecut-wasm";
import type {
	FrameDescriptor,
	NativeMaskPoint,
	NativeMaskRecipe,
	NativeMaskTextRecipe,
	RenderedTextureDescriptor,
	TextureCanvasDrawFn,
	TextureUploadDescriptor,
} from "./compositor/types";
import type { MotionGaugeStatuses } from "./motion-gauge";
import type { PreparedPanoramaSphere } from "./panorama-sphere-frame";
import { createOffscreenCanvas } from "./canvas-utils";

/** JSON request sent to the Rust scene-frame owner. `time` is timeline ticks. */
export interface SceneFrameRequest {
	readonly payload: unknown;
	readonly time: number;
	readonly width: number;
	readonly height: number;
	readonly positionScale?: number;
	readonly background?: unknown;
	/** Coded-axis dimensions plus clockwise container rotation, applied once by Rust. */
	readonly media?: Readonly<
		Record<
			string,
			{
				readonly width: number;
				readonly height: number;
				readonly rotation: number;
				readonly contentHash?: string;
			}
		>
	>;
	readonly contributions?: Readonly<Record<string, unknown>>;
}

export type SceneTextureKind =
	| "video"
	| "image"
	| "sticker"
	| "graphic"
	| "gauge"
	| "text"
	| "solid-color"
	| "linear-gradient"
	| "mask-shape"
	| "scene"
	| "pixelmask"
	| "provider";

export interface SceneTextureRequest {
	readonly id: string;
	readonly kind: SceneTextureKind;
	readonly occurrenceId: string;
	readonly mediaId?: string;
	readonly sourceTime?: number;
	readonly localTime?: number;
	readonly params?: Record<string, unknown>;
	readonly recipe?: Record<string, unknown>;
	readonly scene?: SceneFrameOutput;
	readonly width: number;
	readonly height: number;
}

export interface SceneFrameDiagnostic {
	readonly code: string;
	readonly message: string;
	readonly occurrenceId?: string;
	readonly raw?: unknown;
}

export interface SceneFrameOutput {
	readonly frame: FrameDescriptor;
	readonly textures: readonly SceneTextureRequest[];
	readonly diagnostics: readonly SceneFrameDiagnostic[];
	readonly audio: readonly unknown[];
}

/**
 * Adopt ownership of one immutable snapshot for the frame being built. The
 * frame drains adopted cleanups on `release()` in reverse adoption order;
 * adopting after release runs the cleanup immediately so a failed or already
 * released preparation can never orphan pixels.
 */
export type OwnPreparedFrameResource = (release: () => void) => void;

export interface PreparedSceneFrame extends Omit<SceneFrameOutput, "textures"> {
	readonly textures: TextureUploadDescriptor[];
	readonly panoramaSphere?: PreparedPanoramaSphere;
	readonly motionGaugeStatuses?: MotionGaugeStatuses;
	/**
	 * Idempotent. Closes only snapshots this frame owns; cached computation
	 * sources (decoded video, images, shared raster caches) are left intact.
	 */
	release(): void;
}

/**
 * A provider-owned pixel-mask matte resolved to real RGBA pixels. `id` must be
 * the Rust texture id (`matte:<occurrence>/<mask>`) so mask recipes can route
 * their `matteTextureId` to these bytes before rasterization.
 */
export interface PixelMaskMaterial {
	readonly id: string;
	readonly rgba: Uint8Array;
	readonly width: number;
	readonly height: number;
	readonly contentHash?: string;
}

/**
 * Host rasterizer boundary. A frame may await one font session per family;
 * non-font recipes resolve synchronously through the same methods.
 */
export interface SceneRecipeRasterizer {
	rasterizeJson(recipeJson: string): Uint8Array | Promise<Uint8Array>;
	rasterizeMaskJson?(
		recipeJson: string,
		matteRgba: Uint8Array,
		matteWidth: number,
		matteHeight: number,
	): Uint8Array | Promise<Uint8Array>;
	free?(): void;
}

export interface SceneTextureMaterializers {
	/**
	 * Resolve only source textures. Geometry and timing are already final.
	 * A null result skips this texture for the frame (video not decoded yet
	 * during playback); the compositor renders the clip without that layer
	 * and the caller retries on the next pass.
	 */
	readonly source: (
		request: SceneTextureRequest,
	) => Promise<Extract<
		TextureUploadDescriptor,
		{ kind: "external" | "video-frame" | "native-texture" | "placeholder" }
	> | null>;
	/** Materialize project-scoped mattes into the exact Rust texture id. */
	readonly pixelMask?: (
		request: SceneTextureRequest,
	) => Promise<PixelMaskMaterial> | PixelMaskMaterial;
	/** Composite a nested scene from its already-materialized outputs. */
	readonly scene?: (
		request: SceneTextureRequest,
		nested: PreparedSceneFrame,
		own: OwnPreparedFrameResource,
	) => Promise<
		Extract<
			TextureUploadDescriptor,
			{ kind: "external" | "native-texture" | "placeholder" }
		>
	>;
	/** A reusable rasterizer selected and owned by the host. */
	readonly rasterizer?: SceneRecipeRasterizer;
}

type SceneFrameBuildFailure = {
	readonly error: { readonly code: string; readonly message: string };
};

export interface SceneFrameTransitionMetadata {
	readonly id: string;
	readonly type: string;
	readonly params: Record<string, unknown>;
	readonly progress: number;
	readonly elementAId: string;
	readonly elementBId: string;
	readonly occurrenceId: string;
}

export interface SceneFrameMetadataEntry {
	readonly occurrenceId: string;
	readonly elementId: string;
	readonly trackId: string;
	readonly type: string;
	readonly params: Record<string, unknown>;
	readonly effectParams?: Record<string, unknown>;
	readonly maskParams?: Record<string, unknown>;
	readonly sourceTime?: number;
	readonly motionSourceOccurrenceId?: string;
	readonly localTime?: number;
	readonly transition?: SceneFrameTransitionMetadata;
	readonly raw?: unknown;
}

export interface SceneFrameMetadata {
	readonly entries: readonly SceneFrameMetadataEntry[];
	readonly diagnostics: readonly SceneFrameDiagnostic[];
	readonly audio: readonly unknown[];
}

export function resolveSceneFrameMetadata(
	request: SceneFrameRequest,
): SceneFrameMetadata {
	const decoded = JSON.parse(
		resolveSceneFrameMetadataJson(JSON.stringify(request)),
	) as SceneFrameMetadata | SceneFrameBuildFailure;
	if ("error" in decoded) {
		throw new Error(
			`Rust scene-frame metadata failed (${decoded.error.code}): ${decoded.error.message}`,
		);
	}
	return decoded;
}

interface ResolvedMatte {
	readonly material: PixelMaskMaterial;
	readonly contentHash: string;
}

type DescriptorRecipe = NonNullable<RenderedTextureDescriptor["recipe"]>;

type FrameResourceScope = {
	readonly own: OwnPreparedFrameResource;
	readonly release: () => void;
};

function createFrameResourceScope(): FrameResourceScope {
	const pending: (() => void)[] = [];
	let released = false;
	return {
		own: (release) => {
			if (released) {
				release();
				return;
			}
			pending.push(release);
		},
		release: () => {
			if (released) return;
			released = true;
			// Reverse adoption order: the most recently composited snapshot is
			// released first, matching the order consumers finish using them.
			let firstError: unknown;
			for (const release of pending.splice(0).reverse()) {
				try {
					release();
				} catch (error) {
					firstError ??= error;
				}
			}
			if (firstError) throw firstError;
		},
	};
}

/**
 * Evaluate a raw scene in Rust, then materialize only the resource requests it
 * returns. This function deliberately does not import or invoke the TS scene
 * resolver, descriptor builder, or any geometry/time calculation.
 */
export async function materializeSceneFrameOutput(
	output: SceneFrameOutput,
	materializers: SceneTextureMaterializers,
): Promise<PreparedSceneFrame> {
	const scope = createFrameResourceScope();
	const mattes = new Map<string, ResolvedMatte>();
	const descriptors: (TextureUploadDescriptor | null | undefined)[] = new Array(
		output.textures.length,
	);

	try {
		// Provider mattes must exist before any mask recipe can route its
		// `matteTextureId`, so resolve every pixel mask before other textures.
		await Promise.all(
			output.textures.map(async (texture, index) => {
				if (texture.kind !== "pixelmask") return;
				if (!materializers.pixelMask) {
					throw new Error(
						`Pixel mask texture ${texture.id} has no matte materializer`,
					);
				}
				const material = await materializers.pixelMask(texture);
				if (material.id !== texture.id) {
					throw new Error(
						`Pixel mask materializer changed Rust texture id ${texture.id} to ${material.id}`,
					);
				}
				if (
					!Number.isInteger(material.width) ||
					!Number.isInteger(material.height) ||
					material.width <= 0 ||
					material.height <= 0 ||
					material.rgba.byteLength !== material.width * material.height * 4
				) {
					throw new Error(
						`Pixel mask materializer returned invalid RGBA for ${texture.id}`,
					);
				}
				const contentHash =
					material.contentHash ??
					`${material.width}x${material.height}:${hashRgba(material.rgba)}`;
				mattes.set(texture.id, { material, contentHash });
				descriptors[index] = renderedFromRgba({
					id: texture.id,
					rgba: material.rgba,
					width: material.width,
					height: material.height,
					contentHash,
					own: scope.own,
				});
			}),
		);

		await Promise.all(
			output.textures.map(async (texture, index) => {
				if (texture.kind === "pixelmask") return;
				if (texture.scene) {
					descriptors[index] = await materializeNestedScene(
						texture,
						texture.scene,
						materializers,
						scope.own,
					);
					return;
				}
				if (texture.recipe) {
					descriptors[index] = await materializeRecipe(
						texture,
						materializers.rasterizer,
						mattes,
						scope.own,
					);
					return;
				}
				descriptors[index] = await materializeSource(
					texture,
					materializers.source,
				);
			}),
		);

		const textures = output.textures.map((texture, index) => {
			const descriptor = descriptors[index];
			if (!descriptor) {
				throw new Error(`Texture ${texture.id} was not materialized`);
			}
			return descriptor;
		});
		return { ...output, textures, release: scope.release };
	} catch (error) {
		// A partially materialized frame must not strand snapshots the caller
		// will never receive a handle to.
		try {
			scope.release();
		} catch {
			// The preparation error is the actionable failure; cleanup failures
			// must not replace it.
		}
		throw error;
	}
}

export async function buildSceneFrame(
	request: SceneFrameRequest,
	materializers: SceneTextureMaterializers,
): Promise<PreparedSceneFrame> {
	const decoded = JSON.parse(buildSceneFrameJson(JSON.stringify(request))) as
		| SceneFrameOutput
		| SceneFrameBuildFailure;
	if ("error" in decoded) {
		throw new Error(
			`Rust scene-frame build failed (${decoded.error.code}): ${decoded.error.message}`,
		);
	}
	return materializeSceneFrameOutput(decoded, materializers);
}

async function materializeSource(
	texture: SceneTextureRequest,
	source: SceneTextureMaterializers["source"],
): Promise<Extract<
	TextureUploadDescriptor,
	{ kind: "external" | "video-frame" | "native-texture" | "placeholder" }
> | null> {
	const materialized = await source(texture);
	if (materialized === null) return null;
	if (materialized.id !== texture.id) {
		throw new Error(
			`Texture materializer changed Rust texture id ${texture.id} to ${materialized.id}`,
		);
	}
	return materialized;
}

async function materializeNestedScene(
	texture: SceneTextureRequest,
	nested: SceneFrameOutput,
	materializers: SceneTextureMaterializers,
	own: OwnPreparedFrameResource,
): Promise<
	Extract<
		TextureUploadDescriptor,
		{ kind: "external" | "native-texture" | "placeholder" }
	>
> {
	if (!materializers.scene) {
		throw new Error(
			`Nested scene texture ${texture.id} has no scene materializer`,
		);
	}
	const preparedNested = await materializeSceneFrameOutput(
		nested,
		materializers,
	);
	try {
		// The nested frame is an intermediate: the compositor copies it into
		// the parent's owned snapshot before returning, so it is drained here
		// instead of being kept for the top-level frame's lifetime.
		const materialized = await materializers.scene(
			texture,
			preparedNested,
			own,
		);
		if (materialized.id !== texture.id) {
			throw new Error(
				`Nested scene materializer changed Rust texture id ${texture.id}`,
			);
		}
		return materialized;
	} finally {
		preparedNested.release();
	}
}

async function materializeRecipe(
	texture: SceneTextureRequest,
	rasterizer: SceneTextureMaterializers["rasterizer"],
	mattes: ReadonlyMap<string, ResolvedMatte>,
	own: OwnPreparedFrameResource,
): Promise<RenderedTextureDescriptor> {
	if (!rasterizer) {
		throw new Error(`Rust recipe ${texture.id} requires a texture rasterizer`);
	}
	if (
		!Number.isInteger(texture.width) ||
		!Number.isInteger(texture.height) ||
		texture.width <= 0 ||
		texture.height <= 0
	) {
		throw new Error(`Rust recipe ${texture.id} is missing valid dimensions`);
	}
	const sourceRecipe = texture.recipe ?? {};
	const recipe: Record<string, unknown> = {
		...sourceRecipe,
		kind: sourceRecipe.kind ?? texture.kind,
		width: texture.width,
		height: texture.height,
	};
	const recipeJson = JSON.stringify(recipe);
	const matteId =
		typeof sourceRecipe.matteTextureId === "string"
			? sourceRecipe.matteTextureId
			: undefined;
	let matte: ResolvedMatte | undefined;
	let rgba: Uint8Array;
	if (matteId) {
		matte = mattes.get(matteId);
		if (!matte) {
			throw new Error(
				`Mask texture ${texture.id} references an unavailable matte ${matteId}`,
			);
		}
		if (!rasterizer.rasterizeMaskJson) {
			throw new Error(
				`Rust rasterizer cannot materialize the matte for ${texture.id}`,
			);
		}
		const cacheKey = `${texture.id}|${recipeJson}|matte:${matte.contentHash}|${texture.width}x${texture.height}`;
		const cached = matteRasterCache.get(cacheKey);
		if (
			cached &&
			cached.width === texture.width &&
			cached.height === texture.height
		) {
			rgba = cached.rgba;
		} else {
			rgba = await rasterizer.rasterizeMaskJson(
				recipeJson,
				matte.material.rgba,
				matte.material.width,
				matte.material.height,
			);
			matteRasterCache.delete(cacheKey);
			while (matteRasterCache.size >= MATTE_RASTER_CACHE_MAX) {
				const oldest = matteRasterCache.keys().next().value;
				if (oldest === undefined) break;
				matteRasterCache.delete(oldest);
			}
			matteRasterCache.set(cacheKey, {
				rgba,
				width: texture.width,
				height: texture.height,
			});
		}
	} else {
		rgba = await rasterizer.rasterizeJson(recipeJson);
	}
	if (!(rgba instanceof Uint8Array)) {
		throw new Error(`Rasterizer returned non-byte RGBA for ${texture.id}`);
	}
	if (rgba.byteLength !== texture.width * texture.height * 4) {
		throw new Error(`Rasterizer returned invalid RGBA size for ${texture.id}`);
	}
	const descriptorRecipe = descriptorRecipeFor(recipe);
	const contentHash = matte
		? `${recipeJson}|matte:${matte.contentHash}`
		: recipeJson;
	return {
		kind: "rendered",
		id: texture.id,
		contentHash,
		width: texture.width,
		height: texture.height,
		draw: rgbaDraw(texture.id, rgba, texture.width, texture.height, own),
		...(descriptorRecipe ? { recipe: descriptorRecipe } : {}),
	};
}

interface MatteRasterCacheEntry {
	readonly rgba: Uint8Array;
	readonly width: number;
	readonly height: number;
}

/**
 * Mask rasterization takes full-canvas recipes (a 4096×3072 matte mask
 * allocates ~50MB per frame at 60fps); playback only ever re-rasterizes when
 * the recipe or matte content actually changes. Keyed by content identity, so
 * animated mask params and edited mattes still invalidate.
 */
const matteRasterCache = new Map<string, MatteRasterCacheEntry>();
const MATTE_RASTER_CACHE_MAX = 32;

function renderedFromRgba({
	id,
	rgba,
	width,
	height,
	contentHash,
	own,
}: {
	readonly id: string;
	readonly rgba: Uint8Array;
	readonly width: number;
	readonly height: number;
	readonly contentHash: string;
	readonly own: OwnPreparedFrameResource;
}): RenderedTextureDescriptor {
	return {
		kind: "rendered",
		id,
		contentHash,
		width,
		height,
		draw: rgbaDraw(id, rgba, width, height, own),
	};
}

/**
 * Maps a Rust recipe into the existing native data-only union only when every
 * field is genuinely supported. Graphic and CSS-background recipes are
 * authored data for the shared rasterizer, so they cross as-is (unknown extra
 * fields preserved) instead of forcing an RGBA fallback. Matte-backed pixel
 * masks omit `recipe` because their pixels are host-owned resources.
 */
function descriptorRecipeFor(
	recipe: Record<string, unknown>,
): DescriptorRecipe | undefined {
	switch (recipe.kind) {
		case "solid-color":
			return typeof recipe.color === "string"
				? { kind: "solid-color", color: recipe.color }
				: undefined;
		case "graphic": {
			const { definitionId, params } = recipe;
			if (typeof definitionId !== "string" || definitionId.length === 0) {
				return undefined;
			}
			if (
				params !== undefined &&
				params !== null &&
				(typeof params !== "object" || Array.isArray(params))
			) {
				return undefined;
			}
			return {
				...recipe,
				kind: "graphic",
				definitionId,
				params:
					params === undefined || params === null
						? {}
						: (params as Record<string, unknown>),
			};
		}
		case "css-background": {
			const { css } = recipe;
			if (typeof css !== "string") return undefined;
			return { ...recipe, kind: "css-background", css };
		}
		case "linear-gradient": {
			const { angleDegrees, startColor, endColor } = recipe;
			if (
				typeof angleDegrees !== "number" ||
				!Number.isFinite(angleDegrees) ||
				typeof startColor !== "string" ||
				typeof endColor !== "string"
			) {
				return undefined;
			}
			return { kind: "linear-gradient", angleDegrees, startColor, endColor };
		}
		case "text": {
			const {
				content,
				fontFamily,
				fontSizePx,
				fontWeight,
				fontStyle,
				letterSpacing,
				lineHeightPx,
				color,
				x,
				y,
			} = recipe;
			if (
				typeof content !== "string" ||
				typeof fontFamily !== "string" ||
				typeof fontSizePx !== "number" ||
				!Number.isFinite(fontSizePx) ||
				typeof fontWeight !== "string" ||
				typeof fontStyle !== "string" ||
				typeof letterSpacing !== "number" ||
				!Number.isFinite(letterSpacing) ||
				typeof lineHeightPx !== "number" ||
				!Number.isFinite(lineHeightPx) ||
				typeof color !== "string" ||
				typeof x !== "number" ||
				!Number.isFinite(x) ||
				typeof y !== "number" ||
				!Number.isFinite(y)
			) {
				return undefined;
			}
			const textAlign: "left" | "center" | "right" =
				recipe.textAlign === "left"
					? "left"
					: recipe.textAlign === "right"
						? "right"
						: "center";
			const rotationDegrees =
				typeof recipe.rotationDegrees === "number" &&
				Number.isFinite(recipe.rotationDegrees)
					? recipe.rotationDegrees
					: 0;
			const scaleX =
				typeof recipe.scaleX === "number" && Number.isFinite(recipe.scaleX)
					? recipe.scaleX
					: 1;
			const scaleY =
				typeof recipe.scaleY === "number" && Number.isFinite(recipe.scaleY)
					? recipe.scaleY
					: 1;
			return {
				...recipe,
				kind: "text",
				content,
				fontFamily,
				fontSizePx,
				fontWeight,
				fontStyle,
				textAlign,
				letterSpacing,
				lineHeightPx,
				color,
				x,
				y,
				rotationDegrees,
				scaleX,
				scaleY,
			};
		}
		case "mask-shape":
			return nativeMaskRecipeFor(recipe);
		default:
			return undefined;
	}
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}

function nativeMaskTransformFor(
	value: unknown,
): NativeMaskRecipe["transform"] | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const transform = value as Record<string, unknown>;
	const centerX = finiteNumber(transform.centerX);
	const centerY = finiteNumber(transform.centerY);
	const width = finiteNumber(transform.width);
	const height = finiteNumber(transform.height);
	if (
		centerX === undefined ||
		centerY === undefined ||
		width === undefined ||
		height === undefined
	) {
		return undefined;
	}
	return {
		centerX,
		centerY,
		width,
		height,
		rotationDegrees: finiteNumber(transform.rotationDegrees) ?? 0,
		flipX: transform.flipX === true,
		flipY: transform.flipY === true,
	};
}

function nativeMaskTextFor(value: unknown): NativeMaskTextRecipe | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return undefined;
	}
	const text = value as Record<string, unknown>;
	const recipe: Mutable<NativeMaskTextRecipe> = {};
	if (typeof text.content === "string") recipe.content = text.content;
	if (typeof text.fontFamily === "string") recipe.fontFamily = text.fontFamily;
	if (typeof text.fontWeight === "string") recipe.fontWeight = text.fontWeight;
	if (typeof text.fontStyle === "string") recipe.fontStyle = text.fontStyle;
	if (typeof text.textAlign === "string") recipe.textAlign = text.textAlign;
	if (typeof text.textDecoration === "string") {
		recipe.textDecoration = text.textDecoration;
	}
	const fontSize = finiteNumber(text.fontSize);
	if (fontSize !== undefined) recipe.fontSize = fontSize;
	const letterSpacing = finiteNumber(text.letterSpacing);
	if (letterSpacing !== undefined) recipe.letterSpacing = letterSpacing;
	const lineHeight = finiteNumber(text.lineHeight);
	if (lineHeight !== undefined) recipe.lineHeight = lineHeight;
	return recipe;
}

function nativeMaskPathFor(value: unknown): NativeMaskPoint[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const points: NativeMaskPoint[] = [];
	for (const item of value) {
		if (typeof item !== "object" || item === null || Array.isArray(item)) {
			return undefined;
		}
		const point = item as Record<string, unknown>;
		const x = finiteNumber(point.x);
		const y = finiteNumber(point.y);
		if (x === undefined || y === undefined) return undefined;
		const normalized: Mutable<NativeMaskPoint> = { x, y };
		const inX = finiteNumber(point.inX);
		if (inX !== undefined) normalized.inX = inX;
		const inY = finiteNumber(point.inY);
		if (inY !== undefined) normalized.inY = inY;
		const outX = finiteNumber(point.outX);
		if (outX !== undefined) normalized.outX = outX;
		const outY = finiteNumber(point.outY);
		if (outY !== undefined) normalized.outY = outY;
		points.push(normalized);
	}
	return points;
}

/**
 * Preserves the shared `MaskRasterRecipe` field set. The rasterizer owns shape,
 * affine placement, stroke and inversion math; this boundary only drops
 * recipes whose provider-owned matte pixels cannot cross a data-only channel.
 */
function nativeMaskRecipeFor(
	recipe: Record<string, unknown>,
): NativeMaskRecipe | undefined {
	const shape = recipe.shape;
	if (typeof shape !== "string" || shape.length === 0) return undefined;
	if (shape === "pixelmask" || typeof recipe.matteTextureId === "string") {
		return undefined;
	}
	const width = finiteNumber(recipe.width);
	const height = finiteNumber(recipe.height);
	if (width === undefined || height === undefined) return undefined;
	const mask: Mutable<NativeMaskRecipe> = {
		kind: "mask-shape",
		shape,
		width,
		height,
	};
	const x = finiteNumber(recipe.x);
	if (x !== undefined) mask.x = x;
	const y = finiteNumber(recipe.y);
	if (y !== undefined) mask.y = y;
	const maskWidth = finiteNumber(recipe.maskWidth);
	if (maskWidth !== undefined) mask.maskWidth = maskWidth;
	const maskHeight = finiteNumber(recipe.maskHeight);
	if (maskHeight !== undefined) mask.maskHeight = maskHeight;
	const rotationDegrees = finiteNumber(recipe.rotationDegrees);
	if (rotationDegrees !== undefined) mask.rotationDegrees = rotationDegrees;
	const scale = finiteNumber(recipe.scale);
	if (scale !== undefined) mask.scale = scale;
	const strokeWidth = finiteNumber(recipe.strokeWidth);
	if (strokeWidth !== undefined) mask.strokeWidth = strokeWidth;
	const matteWidth = finiteNumber(recipe.matteWidth);
	if (matteWidth !== undefined) mask.matteWidth = matteWidth;
	const matteHeight = finiteNumber(recipe.matteHeight);
	if (matteHeight !== undefined) mask.matteHeight = matteHeight;
	if (typeof recipe.strokeColor === "string") {
		mask.strokeColor = recipe.strokeColor;
	}
	if (typeof recipe.strokeAlign === "string") {
		mask.strokeAlign = recipe.strokeAlign;
	}
	if (typeof recipe.closed === "boolean") mask.closed = recipe.closed;
	if (typeof recipe.strokeOnly === "boolean") {
		mask.strokeOnly = recipe.strokeOnly;
	}
	if (recipe.transform !== undefined && recipe.transform !== null) {
		const transform = nativeMaskTransformFor(recipe.transform);
		if (!transform) return undefined;
		mask.transform = transform;
	}
	if (recipe.path !== undefined && recipe.path !== null) {
		const path = nativeMaskPathFor(recipe.path);
		if (!path) return undefined;
		mask.path = path;
	}
	if (recipe.text !== undefined && recipe.text !== null) {
		const text = nativeMaskTextFor(recipe.text);
		if (!text) return undefined;
		mask.text = text;
	}
	return mask;
}

function createRgbaSurface(
	rgba: Uint8Array,
	width: number,
	height: number,
): OffscreenCanvas | HTMLCanvasElement {
	const surface = createOffscreenCanvas({ width, height });
	const ctx = surface.getContext("2d") as
		| CanvasRenderingContext2D
		| OffscreenCanvasRenderingContext2D
		| null;
	if (!ctx) {
		throw new Error(
			`Unable to create an RGBA upload surface for ${width}x${height}`,
		);
	}
	// Reuse ordinary ArrayBuffer pixels; ImageData requires a copy for shared memory.
	const pixels =
		rgba.buffer instanceof ArrayBuffer
			? new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength)
			: new Uint8ClampedArray(rgba);
	ctx.putImageData(new ImageData(pixels, width, height), 0, 0);
	return surface;
}

/**
 * Draws rasterizer-owned RGBA at its intrinsic size through the target
 * context's current transform. Upload surfaces are capped (2048 desktop /
 * 512 Android) and scale the context before `draw`, so `putImageData` would
 * bypass the CTM, clip the full-size raster, and leave the capped texture
 * mostly empty. The full-resolution surface is built lazily once per
 * descriptor; content-hash caching above this boundary skips the draw on
 * unchanged textures.
 *
 * The release is adopted at descriptor creation, not first draw, so a frame
 * that fails before uploading (or is never drawn) still drops the retained
 * raster on `release()`. A draw after release fails instead of allocating a
 * surface the frame scope can no longer see.
 */
function rgbaDraw(
	id: string,
	rgba: Uint8Array,
	width: number,
	height: number,
	own: OwnPreparedFrameResource,
): TextureCanvasDrawFn {
	let pending: Uint8Array | null = rgba;
	let surface: OffscreenCanvas | HTMLCanvasElement | null = null;
	let released = false;
	const release = () => {
		if (released) return;
		released = true;
		pending = null;
		if (surface) {
			surface.width = 0;
			surface.height = 0;
			surface = null;
		}
	};
	own(release);
	return (ctx) => {
		if (released) {
			throw new Error(`Rendered texture ${id} was drawn after release`);
		}
		if (!surface) {
			if (!pending) {
				throw new Error(
					`Rendered texture ${id} has no pixel source (${width}x${height})`,
				);
			}
			surface = createRgbaSurface(pending, width, height);
			pending = null;
		}
		ctx.drawImage(surface, 0, 0, width, height);
	};
}

function hashRgba(rgba: Uint8Array): string {
	let hash = 0x811c9dc5;
	for (let index = 0; index < rgba.length; index++) {
		hash ^= rgba[index];
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16);
}
