import { TextureRecipeRasterizer as WasmTextureRecipeRasterizer } from "rimecut-wasm";
import {
	loadFontBytes,
	type GoogleFontStyle,
	type LoadedFontBytes,
} from "@/lib/fonts/google-fonts";

const MAX_RASTER_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_RASTER_CACHE_ENTRIES = 32;

interface CachedRaster {
	readonly rasterizer: WasmTextureRecipeRasterizer;
	readonly pixels: Uint8Array;
	readonly byteSize: number;
}

/** Neutral recipe fields read by the host before handing JSON to Rust. */
interface TextureRecipeJson {
	readonly kind?: unknown;
	readonly shape?: unknown;
	readonly content?: unknown;
	readonly fontFamily?: unknown;
	readonly fontWeight?: unknown;
	readonly fontStyle?: unknown;
	readonly text?: unknown;
	readonly [key: string]: unknown;
}

interface TextureRecipeTextJson {
	readonly content?: unknown;
	readonly fontFamily?: unknown;
	readonly fontWeight?: unknown;
	readonly fontStyle?: unknown;
}

interface FontRecipeRequest {
	readonly family: string;
	readonly weight: string;
	readonly style: string;
	readonly text: string;
}

/** The bytes are the session identity: equal bytes must share one WASM font. */
function fontSourceKey(loaded: LoadedFontBytes): string {
	return (
		loaded.subset ??
		`${loaded.source}\u0000${loaded.resolved.family ?? ""}\u0000${loaded.resolved.weight ?? ""}\u0000${loaded.resolved.style ?? ""}`
	);
}

function parseRecipe(recipeJson: string): TextureRecipeJson {
	const value = JSON.parse(recipeJson) as TextureRecipeJson | null;
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error("Texture recipe must be a JSON object");
	}
	return value;
}

/**
 * Fonts are selected only for recipes that actually shape glyphs. Graphics,
 * CSS backgrounds and ordinary mask shapes never parse or fetch a font.
 */
function fontRequestForRecipe(
	recipe: TextureRecipeJson,
): FontRecipeRequest | null {
	if (recipe.kind === "text") {
		return {
			family:
				typeof recipe.fontFamily === "string" ? recipe.fontFamily : "Arial",
			weight:
				typeof recipe.fontWeight === "string" ? recipe.fontWeight : "normal",
			style: typeof recipe.fontStyle === "string" ? recipe.fontStyle : "normal",
			text: typeof recipe.content === "string" ? recipe.content : "",
		};
	}
	if (recipe.kind === "mask-shape" && recipe.shape === "text") {
		const text: TextureRecipeTextJson =
			typeof recipe.text === "object" &&
			recipe.text !== null &&
			!Array.isArray(recipe.text)
				? (recipe.text as TextureRecipeTextJson)
				: {};
		return {
			family: typeof text.fontFamily === "string" ? text.fontFamily : "Arial",
			weight: typeof text.fontWeight === "string" ? text.fontWeight : "normal",
			style: typeof text.fontStyle === "string" ? text.fontStyle : "normal",
			text: typeof text.content === "string" ? text.content : "",
		};
	}
	return null;
}

/**
 * Owns every WASM `TextureRecipeRasterizer` used by the host. Font sessions are
 * cached by the font source actually selected, so a frame only reuses an
 * existing session and equal sources share one WASM font. Font byte fetches are
 * started once by the Google font loader and never re-sent per frame.
 * Recipe pixels are borrowed read-only and retained in a bounded LRU; callers
 * must not mutate or transfer their buffers. Real matte bytes are never cached.
 *
 * `free()` is terminal and idempotent: calls after disposal are rejected, and a
 * load that resolves after disposal must not construct or register a session.
 */
export class HostTextureRasterizer {
	private readonly fontRasterizers = new Map<
		string,
		WasmTextureRecipeRasterizer
	>();
	private noFontRasterizer: WasmTextureRecipeRasterizer | null = null;
	private disposed = false;
	private readonly rasters = new Map<string, CachedRaster>();
	private rasterBytes = 0;

	async rasterizeJson(recipeJson: string): Promise<Uint8Array> {
		this.assertOpen();
		const recipe = parseRecipe(recipeJson);
		const fontRequest = fontRequestForRecipe(recipe);
		const rasterizer = fontRequest
			? await this.fontRasterizer(fontRequest)
			: this.plainRasterizer();
		this.assertOpen();
		const cached = this.rasters.get(recipeJson);
		if (cached?.rasterizer === rasterizer) {
			this.rasters.delete(recipeJson);
			this.rasters.set(recipeJson, cached);
			return cached.pixels;
		}
		const pixels = rasterizer.rasterizeJson(recipeJson);
		if (cached) {
			this.rasters.delete(recipeJson);
			this.rasterBytes -= cached.byteSize;
		}
		const byteSize = pixels.byteLength + recipeJson.length * 2;
		if (byteSize <= MAX_RASTER_CACHE_BYTES) {
			while (
				this.rasters.size >= MAX_RASTER_CACHE_ENTRIES ||
				this.rasterBytes + byteSize > MAX_RASTER_CACHE_BYTES
			) {
				const oldest = this.rasters.entries().next().value;
				if (!oldest) break;
				this.rasters.delete(oldest[0]);
				this.rasterBytes -= oldest[1].byteSize;
			}
			this.rasters.set(recipeJson, { rasterizer, pixels, byteSize });
			this.rasterBytes += byteSize;
		}
		return pixels;
	}

	async rasterizeMaskJson(
		recipeJson: string,
		matteRgba: Uint8Array,
		matteWidth: number,
		matteHeight: number,
	): Promise<Uint8Array> {
		this.assertOpen();
		if (matteRgba.byteLength === 0) return this.rasterizeJson(recipeJson);
		const recipe = parseRecipe(recipeJson);
		const fontRequest = fontRequestForRecipe(recipe);
		const rasterizer = fontRequest
			? await this.fontRasterizer(fontRequest)
			: this.plainRasterizer();
		this.assertOpen();
		return rasterizer.rasterizeMaskJson(
			recipeJson,
			matteRgba,
			matteWidth,
			matteHeight,
		);
	}

	free(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.rasters.clear();
		this.rasterBytes = 0;
		for (const rasterizer of this.fontRasterizers.values()) {
			rasterizer.free();
		}
		this.fontRasterizers.clear();
		this.noFontRasterizer?.free();
		this.noFontRasterizer = null;
	}

	private assertOpen(): void {
		if (this.disposed) {
			throw new Error("HostTextureRasterizer has been disposed");
		}
	}

	private plainRasterizer(): WasmTextureRecipeRasterizer {
		this.assertOpen();
		this.noFontRasterizer ??= new WasmTextureRecipeRasterizer(
			new Uint8Array(0),
		);
		return this.noFontRasterizer;
	}

	private async fontRasterizer(
		request: FontRecipeRequest,
	): Promise<WasmTextureRecipeRasterizer> {
		const style: GoogleFontStyle = /^(italic|oblique)/i.test(request.style)
			? "italic"
			: "normal";
		const normalizedWeight = request.weight.trim().toLowerCase();
		let weight = 400;
		if (normalizedWeight === "bold") {
			weight = 700;
		} else if (normalizedWeight !== "normal") {
			const parsed = Number.parseInt(normalizedWeight, 10);
			if (Number.isFinite(parsed)) weight = parsed;
		}
		const loaded = await loadFontBytes({
			family: request.family,
			weight,
			style,
			text: request.text,
		});
		// The load crosses an await boundary: disposal may have happened while it
		// was pending, so never allocate a WASM font session afterwards.
		this.assertOpen();
		const source = fontSourceKey(loaded);
		const cached = this.fontRasterizers.get(source);
		if (cached) return cached;
		const rasterizer = new WasmTextureRecipeRasterizer(loaded.bytes);
		this.fontRasterizers.set(source, rasterizer);
		return rasterizer;
	}
}
