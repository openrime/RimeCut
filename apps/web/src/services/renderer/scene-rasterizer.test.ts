import { afterAll, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
	clearFontAtlasCache,
	setFontDiagnosticSink,
	type FontSourceDiagnostic,
} from "@/lib/fonts/google-fonts";
import { HostTextureRasterizer } from "./scene-rasterizer";

/**
 * The host rasterizer is only worth testing through the shared Rust core: the
 * whole point of this class is which real `TextureRecipeRasterizer` session a
 * frame reuses. Fonts therefore come from the repository's real Noto Sans
 * fixture (the same bytes the WASM crate embeds), never dummy bytes.
 */
const NOTO_SANS_BYTES = new Uint8Array(
	readFileSync(
		new URL(
			"../../../../../rust/crates/compositor/tests/fixtures/NotoSans-Regular.ttf",
			import.meta.url,
		),
	),
);

const originalFetch = globalThis.fetch;
const FONT_URL = "https://example.test/demo-latin.ttf";
const FONT_CSS = `@font-face { font-family: "Demo"; font-style: normal; font-weight: 400; src: url("${FONT_URL}") format("truetype"); }`;

const solidRecipe = JSON.stringify({
	kind: "solid-color",
	width: 2,
	height: 2,
	color: "#ff0000",
});

const textRecipe = JSON.stringify({
	kind: "text",
	width: 64,
	height: 32,
	content: "Hi",
	fontFamily: "Demo",
	fontSizePx: 16,
	fontWeight: "normal",
	fontStyle: "normal",
	textAlign: "left",
	letterSpacing: 0,
	lineHeightPx: 16,
	color: "#ffffff",
	x: 0,
	y: 24,
});

let diagnostics: FontSourceDiagnostic[] = [];

function serveFonts({ gated = false }: { gated?: boolean } = {}): {
	fontStarted: Promise<void>;
	releaseFont: () => void;
} {
	let notifyFontStarted = () => {};
	let releaseFont = () => {};
	const fontStarted = new Promise<void>((resolve) => {
		notifyFontStarted = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		releaseFont = resolve;
	});
	globalThis.fetch = (async (input: string | URL | Request) => {
		const url =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.href
					: input.url;
		if (url.startsWith("https://fonts.googleapis.com/css2")) {
			return new Response(FONT_CSS, { status: 200 });
		}
		notifyFontStarted();
		if (gated) await gate;
		return new Response(NOTO_SANS_BYTES, { status: 200 });
	}) as unknown as typeof fetch;
	return { fontStarted, releaseFont };
}

beforeEach(() => {
	diagnostics = [];
	clearFontAtlasCache();
	setFontDiagnosticSink((diagnostic) => {
		diagnostics.push(diagnostic);
	});
});

afterAll(() => {
	setFontDiagnosticSink(null);
	globalThis.fetch = originalFetch;
});

test("rasterizes real recipe pixels and free is terminal", async () => {
	const host = new HostTextureRasterizer();

	const rgba = await host.rasterizeJson(solidRecipe);
	expect(rgba.byteLength).toBe(16);
	expect(Array.from(rgba)).toEqual([
		255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255,
	]);

	host.free();
	host.free();

	await expect(host.rasterizeJson(solidRecipe)).rejects.toBeInstanceOf(Error);
	await expect(
		host.rasterizeMaskJson(solidRecipe, new Uint8Array(0), 0, 0),
	).rejects.toBeInstanceOf(Error);
});

test("a font load pending across free rejects without publishing a session", async () => {
	const { fontStarted, releaseFont } = serveFonts({ gated: true });
	const host = new HostTextureRasterizer();
	const pending = host.rasterizeJson(textRecipe);

	await fontStarted;
	host.free();
	releaseFont();

	await expect(pending).rejects.toBeInstanceOf(Error);
	// The disposed host stays closed for every later frame.
	await expect(host.rasterizeJson(textRecipe)).rejects.toBeInstanceOf(Error);
});

test("concurrent and repeated text frames render identical real pixels", async () => {
	serveFonts();
	const host = new HostTextureRasterizer();

	try {
		const [first, second] = await Promise.all([
			host.rasterizeJson(textRecipe),
			host.rasterizeJson(textRecipe),
		]);
		const third = await host.rasterizeJson(textRecipe);

		expect(first.byteLength).toBe(64 * 32 * 4);
		expect(second).toEqual(first);
		expect(third).toEqual(first);
		// The requested family resolved to real font bytes, not the bundled
		// fallback; otherwise every glyph would be missing or substituted.
		expect(diagnostics).toEqual([]);
		expect(first.some((channel, index) => index % 4 === 3 && channel > 0)).toBe(
			true,
		);
	} finally {
		host.free();
	}
});

test("text edits invalidate cached glyph shapes and colors", async () => {
	serveFonts();
	const host = new HostTextureRasterizer();
	try {
		const original = await host.rasterizeJson(textRecipe);
		const recolored = await host.rasterizeJson(
			JSON.stringify({ ...JSON.parse(textRecipe), color: "#ff0000" }),
		);
		const rewritten = await host.rasterizeJson(
			JSON.stringify({ ...JSON.parse(textRecipe), content: "WW" }),
		);
		const firstInk = (pixels: Uint8Array) => {
			for (let offset = 0; offset < pixels.length; offset += 4) {
				if (pixels[offset + 3] > 0)
					return Array.from(pixels.subarray(offset, offset + 3));
			}
			throw new Error("Text did not render any glyphs");
		};
		expect(firstInk(original)).toEqual([255, 255, 255]);
		expect(firstInk(recolored)).toEqual([255, 0, 0]);
		expect(rewritten).not.toEqual(original);
		expect(await host.rasterizeJson(textRecipe)).toEqual(original);
	} finally {
		host.free();
	}
});

test("a mutable provider matte is never reused as stale recipe pixels", async () => {
	const host = new HostTextureRasterizer();
	const matte = new Uint8Array(2 * 2 * 4);
	const recipe = JSON.stringify({
		kind: "mask-shape",
		shape: "pixelmask",
		width: 2,
		height: 2,
		x: 1,
		y: 1,
		maskWidth: 2,
		maskHeight: 2,
		matteTextureId: "matte",
	});
	try {
		const transparent = await host.rasterizeMaskJson(recipe, matte, 2, 2);
		expect(Array.from(transparent)).toEqual(new Array(16).fill(0));
		matte.fill(255);
		const opaque = await host.rasterizeMaskJson(recipe, matte, 2, 2);
		expect(Array.from(opaque).filter((_, index) => index % 4 === 3)).toEqual([
			255, 255, 255, 255,
		]);
	} finally {
		host.free();
	}
});
