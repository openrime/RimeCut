import type { FontAtlas } from "@/lib/fonts/types";
import { SYSTEM_FONTS } from "@/lib/fonts/system-fonts";

const GOOGLE_FONTS_CSS = "https://fonts.googleapis.com/css2";
const FONT_ATLAS_PATH = "/fonts/font-atlas.json";
const FONT_CHUNK_PATH_PREFIX = "/fonts/font-chunk-";
// Remote font availability must not indefinitely block scene preparation/autosave.
const FONT_LOAD_TIMEOUT_MS = 3000;

const fullLoaded = new Set<string>();
const cssFaceCache = new Map<string, Promise<readonly CssFontFace[]>>();
const fontFileCache = new Map<string, Promise<Uint8Array | null>>();

/**
 * The Rust texture rasterizer treats an empty font selection as its bundled
 * OFL Noto Sans fallback. Host code uses that fallback only when the requested
 * family has no accessible bytes, and reports the substitution explicitly.
 */
const BUNDLED_NOTO_FALLBACK_BYTES = new Uint8Array(0);
const BUNDLED_FALLBACK_FAMILY = "Noto Sans";

export type GoogleFontStyle = "normal" | "italic";

/** Face semantics actually encoded in `LoadedFontBytes.bytes`. */
export interface ResolvedFontVariant {
	/** Family the bytes belong to; null is never used for a bundled fallback. */
	readonly family: string | null;
	/** Null when the CSS declares a variable weight axis whose instance is unknown. */
	readonly weight: number | null;
	readonly style: GoogleFontStyle | null;
}

export interface LoadedFontBytes {
	readonly bytes: Uint8Array;
	readonly source: "google" | "bundled-noto";
	/** Requested variant; `resolved` describes the face the bytes actually contain. */
	readonly family: string;
	readonly weight: number;
	readonly style: GoogleFontStyle;
	/** Stable file identity, useful for host caches. */
	readonly subset?: string;
	/** True when the bytes are one complete face instead of unicode-range subsets. */
	readonly fullFace: boolean;
	readonly resolved: ResolvedFontVariant;
}

export interface FontSourceDiagnostic {
	readonly code:
		| "system-font-fallback"
		| "google-font-unavailable"
		| "font-variant-unavailable"
		| "font-subset-coverage";
	readonly family: string;
	readonly message: string;
}

export type FontDiagnosticSink = (diagnostic: FontSourceDiagnostic) => void;

const reportedFontDiagnostics = new Set<string>();
let fontDiagnosticSink: FontDiagnosticSink | null = null;

/**
 * Routes one-shot font diagnostics (missing bytes, fallback substitution,
 * unverifiable subset coverage) to the host. Set `null` to restore console
 * output.
 */
export function setFontDiagnosticSink(sink: FontDiagnosticSink | null): void {
	fontDiagnosticSink = sink;
}

function reportFontDiagnostic(diagnostic: FontSourceDiagnostic): void {
	const key = `${diagnostic.code}:${diagnostic.family}`;
	if (reportedFontDiagnostics.has(key)) return;
	reportedFontDiagnostics.add(key);
	if (fontDiagnosticSink) {
		fontDiagnosticSink(diagnostic);
		return;
	}
	console.warn(`[fonts] ${diagnostic.message}`);
}

let cachedAtlas: FontAtlas | null = null;
let atlasFetchPromise: Promise<FontAtlas | null> | null = null;

function encodeGoogleFontsFamily(family: string): string {
	return family.replace(/ /g, "+");
}

export function getCachedFontAtlas(): FontAtlas | null {
	return cachedAtlas;
}

export function clearFontAtlasCache(): void {
	cachedAtlas = null;
	atlasFetchPromise = null;
	fullLoaded.clear();
	cssFaceCache.clear();
	fontFileCache.clear();
	reportedFontDiagnostics.clear();
}

export function loadFontAtlas(): Promise<FontAtlas | null> {
	if (cachedAtlas) return Promise.resolve(cachedAtlas);
	if (atlasFetchPromise) return atlasFetchPromise;

	atlasFetchPromise = fetch(FONT_ATLAS_PATH)
		.then(async (response) => {
			if (!response.ok) return null;
			const data: FontAtlas = await response.json();
			cachedAtlas = data;
			preloadChunkImages({ atlas: data });
			return data;
		})
		.catch(() => null);

	return atlasFetchPromise;
}

function preloadChunkImages({ atlas }: { atlas: FontAtlas }): void {
	const maxChunk = Math.max(
		...Object.values(atlas.fonts).map((entry) => entry.ch),
	);
	for (let i = 0; i <= maxChunk; i++) {
		// hint browser to preload chunk images without blocking
		const img = new Image();
		img.src = `${FONT_CHUNK_PATH_PREFIX}${i}.avif`;
	}
}

export async function loadFullFont({
	family,
	weights = [400, 700],
}: {
	family: string;
	weights?: number[];
}): Promise<void> {
	if (fullLoaded.has(family)) return;

	const url = `${GOOGLE_FONTS_CSS}?family=${encodeGoogleFontsFamily(family)}:wght@${weights.join(";")}&display=swap`;
	const link = document.createElement("link");
	link.rel = "stylesheet";
	link.href = url;
	const loaded = await new Promise<boolean>((resolve) => {
		const finish = (success: boolean) => {
			clearTimeout(timer);
			link.removeEventListener("load", onLoad);
			link.removeEventListener("error", onError);
			if (!success) link.remove();
			resolve(success);
		};
		const onLoad = () => finish(true);
		const onError = () => finish(false);
		const timer = setTimeout(onError, FONT_LOAD_TIMEOUT_MS);
		link.addEventListener("load", onLoad);
		link.addEventListener("error", onError);
		document.head.appendChild(link);
	});
	if (!loaded) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const ready = await Promise.race([
			Promise.all(
				weights.map((weight) =>
					document.fonts.load(
						`${weight} 16px "${family.replace(/"/g, '\\"')}"`,
					),
				),
			).then(() => true),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), FONT_LOAD_TIMEOUT_MS);
			}),
		]);
		if (ready) fullLoaded.add(family);
	} finally {
		clearTimeout(timer);
	}
}

interface CssFontFace {
	readonly url: string;
	readonly format: string | null;
	readonly ranges: readonly (readonly [number, number])[];
	readonly hasUnicodeRange: boolean;
	readonly style: GoogleFontStyle;
	readonly weight: readonly [number, number];
}

interface SelectedFontFace {
	readonly face: CssFontFace;
	readonly uncovered: readonly number[];
}

const FULL_UNICODE_RANGE: readonly (readonly [number, number])[] = [
	[0, 0x10ffff],
];

/**
 * Google Fonts CSS is requested by family and, for italics, style only. Project
 * text and requested font weights never enter the URL: text coverage is
 * resolved locally against each face's unicode-range, and the Rust text
 * rasterizer synthesizes weights from the resolved face.
 */
function googleFontsCssUrl({
	family,
	style,
}: {
	family: string;
	style: GoogleFontStyle;
}): string {
	const encoded = encodeGoogleFontsFamily(family);
	const axis = style === "italic" ? ":ital@1" : "";
	return `${GOOGLE_FONTS_CSS}?family=${encoded}${axis}&display=swap`;
}

function parseUnicodeRange(
	value: string,
): readonly (readonly [number, number])[] {
	const ranges: [number, number][] = [];
	for (const part of value.split(",")) {
		const token = part.trim().toUpperCase();
		if (!token.startsWith("U+")) continue;
		const body = token.slice(2);
		if (body.includes("?")) {
			const start = Number.parseInt(body.replace(/\?/g, "0"), 16);
			const end = Number.parseInt(body.replace(/\?/g, "F"), 16);
			if (Number.isFinite(start) && Number.isFinite(end))
				ranges.push([start, end]);
			continue;
		}
		const [startText, endText = startText] = body.split("-");
		const start = Number.parseInt(startText, 16);
		const end = Number.parseInt(endText, 16);
		if (Number.isFinite(start) && Number.isFinite(end))
			ranges.push([start, end]);
	}
	return ranges;
}

function parseFontWeight(value: string): readonly [number, number] {
	const weights: number[] = [];
	for (const token of value.trim().split(/\s+/)) {
		const normalized = token.toLowerCase();
		if (normalized === "normal") weights.push(400);
		else if (normalized === "bold") weights.push(700);
		else {
			const parsed = Number.parseInt(normalized, 10);
			if (Number.isFinite(parsed)) weights.push(parsed);
		}
	}
	if (weights.length === 0) return [400, 400];
	return [
		Math.max(1, Math.min(...weights)),
		Math.min(1000, Math.max(...weights)),
	];
}

function parseCssFontFaces(css: string): readonly CssFontFace[] {
	const faces: CssFontFace[] = [];
	const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
	for (const block of stripped.matchAll(/@font-face\s*\{([\s\S]*?)\}/gi)) {
		const body = block[1];
		const src = /src\s*:\s*([^;]+)/i.exec(body)?.[1] ?? "";
		const srcEntries = [
			...src.matchAll(
				/url\(\s*(['"]?)([^'")]+)\1\s*\)(?:\s*format\(\s*(['"]?)([^'")]+)\3\s*\))?/gi,
			),
		];
		const source =
			srcEntries.find((match) => /woff2/i.test(match[4] ?? "")) ??
			srcEntries[0];
		if (!source) continue;
		const unicodeRange = /unicode-range\s*:\s*([^;]+)/i.exec(body)?.[1];
		const fontStyle = /font-style\s*:\s*([^;]+)/i.exec(body)?.[1]?.trim();
		const fontWeight = /font-weight\s*:\s*([^;]+)/i.exec(body)?.[1]?.trim();
		faces.push({
			url: source[2],
			format: source[4]?.trim().toLowerCase() ?? null,
			ranges: unicodeRange
				? parseUnicodeRange(unicodeRange)
				: FULL_UNICODE_RANGE,
			hasUnicodeRange: unicodeRange !== undefined,
			style:
				fontStyle && /^(italic|oblique)/i.test(fontStyle) ? "italic" : "normal",
			weight: fontWeight ? parseFontWeight(fontWeight) : [400, 400],
		});
	}
	return faces;
}

async function fetchFontResource<T>({
	url,
	read,
	fallback,
}: {
	url: string;
	read: (response: Response) => Promise<T>;
	fallback: T;
}): Promise<T> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), FONT_LOAD_TIMEOUT_MS);
	try {
		const response = await fetch(url, {
			cache: "force-cache",
			signal: controller.signal,
		});
		return response.ok ? await read(response) : fallback;
	} catch {
		return fallback;
	} finally {
		clearTimeout(timer);
	}
}

function loadGoogleFontFaces(url: string): Promise<readonly CssFontFace[]> {
	const cached = cssFaceCache.get(url);
	if (cached) return cached;
	const promise = fetchFontResource({
		url,
		read: async (response) => parseCssFontFaces(await response.text()),
		fallback: [] as readonly CssFontFace[],
	});
	cssFaceCache.set(url, promise);
	return promise;
}

function loadFontFile(url: string): Promise<Uint8Array | null> {
	const cached = fontFileCache.get(url);
	if (cached) return cached;
	const promise = fetchFontResource<Uint8Array | null>({
		url,
		read: async (response) => new Uint8Array(await response.arrayBuffer()),
		fallback: null,
	});
	fontFileCache.set(url, promise);
	return promise;
}

function codePointsOf(text: string): readonly number[] {
	const points = new Set<number>();
	for (const character of text) {
		const point = character.codePointAt(0);
		if (point !== undefined) points.add(point);
	}
	return [...points];
}

function rangeCovered(
	ranges: readonly (readonly [number, number])[],
	point: number,
): boolean {
	return ranges.some(([start, end]) => point >= start && point <= end);
}

/**
 * A face without a declared unicode-range, or whose declared ranges cover the
 * whole Unicode space, is one complete face and therefore covers any text.
 */
function rangesCoverWholeUnicode(
	ranges: readonly (readonly [number, number])[],
): boolean {
	const spans = ranges
		.map(
			([start, end]) => [Math.max(0, start), Math.min(0x10ffff, end)] as const,
		)
		.filter(([start, end]) => start <= end)
		.sort((left, right) => left[0] - right[0]);
	let covered = 0;
	for (const [start, end] of spans) {
		if (start > covered) return false;
		covered = Math.max(covered, end + 1);
		if (covered > 0x10ffff) return true;
	}
	return covered > 0x10ffff;
}

function isFullFace(face: CssFontFace): boolean {
	return !face.hasUnicodeRange || rangesCoverWholeUnicode(face.ranges);
}

/**
 * Prefers an explicit TTF/OTF complete face because a host-side single font
 * session can then cover every script in one text. The Rust rasterizer also
 * decodes woff2, so any complete face is usable.
 */
function pickFullFace(faces: readonly CssFontFace[]): CssFontFace | null {
	const complete = faces.filter(isFullFace);
	if (complete.length === 0) return null;
	return (
		complete.find((face) =>
			/^(truetype|opentype|ttf|otf)$/.test(face.format ?? ""),
		) ?? complete[0]
	);
}

const ASCII_SUBSET_PROBE =
	" abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.,:;!?-–—_()[]{}'\"@#$%&*+=/\\|~`^<>";

/** Whitespace and line breaks never require a glyph to keep layout correct. */
function coverageNeutral(point: number): boolean {
	return point === 0x09 || point === 0x0a || point === 0x0d || point === 0x20;
}

/**
 * Selects one locally listed face. A complete face always wins. Otherwise the
 * returned face must cover every non-neutral code point in `text`; a partial
 * face is returned only so the caller can report the missing coverage, never to
 * render glyphs it does not contain.
 */
function selectFontFace(
	faces: readonly CssFontFace[],
	text: string,
): SelectedFontFace | null {
	if (faces.length === 0) return null;
	const fullFace = pickFullFace(faces);
	if (fullFace) return { face: fullFace, uncovered: [] };
	const requested = codePointsOf(text).filter(
		(point) => !coverageNeutral(point),
	);
	const required =
		text.length === 0 || requested.length === 0
			? codePointsOf(ASCII_SUBSET_PROBE)
			: requested;
	const asciiProbe = codePointsOf(ASCII_SUBSET_PROBE);
	let best: CssFontFace | null = null;
	let bestUncovered: readonly number[] = requested;
	let bestScore = Number.NEGATIVE_INFINITY;
	for (const face of faces) {
		const uncovered = requested.filter(
			(point) => !rangeCovered(face.ranges, point),
		);
		let covered = 0;
		let ascii = 0;
		for (const point of required) {
			if (rangeCovered(face.ranges, point)) covered++;
		}
		for (const point of asciiProbe) {
			if (rangeCovered(face.ranges, point)) ascii++;
		}
		const score = covered * 1_000_000 + ascii * 1_000;
		if (
			best === null ||
			uncovered.length < bestUncovered.length ||
			(uncovered.length === bestUncovered.length && score > bestScore)
		) {
			best = face;
			bestUncovered = uncovered;
			bestScore = score;
		}
	}
	if (!best) return null;
	return { face: best, uncovered: bestUncovered };
}

function weightDistance(face: CssFontFace, weight: number): number {
	if (weight < face.weight[0]) return face.weight[0] - weight;
	if (weight > face.weight[1]) return weight - face.weight[1];
	return 0;
}

/** Narrows to faces that can represent the requested weight locally. */
function nearestWeightFaces(
	faces: readonly CssFontFace[],
	weight: number,
): readonly CssFontFace[] {
	const covering = faces.filter((face) => weightDistance(face, weight) === 0);
	if (covering.length > 0) return covering;
	let best = faces[0];
	for (const face of faces) {
		if (weightDistance(face, weight) < weightDistance(best, weight))
			best = face;
	}
	return faces.filter(
		(face) =>
			face.weight[0] === best.weight[0] && face.weight[1] === best.weight[1],
	);
}

function resolvedFaceWeight(face: CssFontFace): number | null {
	return face.weight[0] === face.weight[1] ? face.weight[0] : null;
}

/**
 * Loads real font bytes once per family/style/subset. Project text and the
 * requested weight never enter a network request: the CSS is requested by
 * family (plus the italic axis), subset selection is local, and the Rust
 * rasterizer synthesizes weight from the resolved face. A partially covering
 * subset is never returned as if it covered the text; when the CSS exposes no
 * complete face, the bundled Noto fallback is used with a capability
 * diagnostic.
 */
function bundledFallback(
	base: Pick<LoadedFontBytes, "family" | "weight" | "style">,
): LoadedFontBytes {
	return {
		...base,
		bytes: BUNDLED_NOTO_FALLBACK_BYTES,
		source: "bundled-noto",
		fullFace: false,
		resolved: { family: BUNDLED_FALLBACK_FAMILY, weight: 400, style: "normal" },
	};
}

export async function loadFontBytes({
	family,
	weight = 400,
	style = "normal",
	text = "",
}: {
	family: string;
	weight?: number;
	style?: GoogleFontStyle;
	text?: string;
}): Promise<LoadedFontBytes> {
	const normalizedWeight = Number.isFinite(weight)
		? Math.min(1000, Math.max(1, Math.round(weight)))
		: 400;
	const normalizedStyle: GoogleFontStyle = /^(italic|oblique)/i.test(style)
		? "italic"
		: "normal";
	const base = {
		family,
		weight: normalizedWeight,
		style: normalizedStyle,
	};
	if (family.trim().length === 0 || SYSTEM_FONTS.has(family)) {
		reportFontDiagnostic({
			code: "system-font-fallback",
			family: family || "(unnamed)",
			message: `System font "${family || "(unnamed)"}" has no accessible font bytes; using the bundled Noto Sans fallback (family parity is not preserved).`,
		});
		return bundledFallback(base);
	}
	const uprightUrl = googleFontsCssUrl({ family, style: "normal" });
	let faces = await loadGoogleFontFaces(
		normalizedStyle === "italic"
			? googleFontsCssUrl({ family, style: "italic" })
			: uprightUrl,
	);
	if (faces.length === 0 && normalizedStyle === "italic") {
		faces = await loadGoogleFontFaces(uprightUrl);
	}
	let resolvedStyle: GoogleFontStyle = normalizedStyle;
	if (faces.length > 0) {
		const styled = faces.filter((face) => face.style === normalizedStyle);
		if (styled.length > 0) {
			faces = styled;
		} else {
			const upright = faces.filter((face) => face.style === "normal");
			if (upright.length > 0) {
				faces = upright;
				resolvedStyle = "normal";
			} else {
				resolvedStyle = faces[0].style;
			}
			if (normalizedStyle !== "normal" && resolvedStyle !== normalizedStyle) {
				reportFontDiagnostic({
					code: "font-variant-unavailable",
					family,
					message: `Google Font "${family}" has no accessible ${normalizedStyle} face; using its upright face (the rasterizer synthesizes ${normalizedStyle}).`,
				});
			}
		}
	}
	if (faces.length > 0) {
		faces = nearestWeightFaces(faces, normalizedWeight);
	}
	const selected = selectFontFace(faces, text);
	if (!selected) {
		reportFontDiagnostic({
			code: "google-font-unavailable",
			family,
			message: `Google Font "${family}" (${normalizedStyle} ${normalizedWeight}) is unavailable; using the bundled Noto Sans fallback (family parity is not preserved).`,
		});
		return bundledFallback(base);
	}
	if (selected.uncovered.length > 0) {
		reportFontDiagnostic({
			code: "font-subset-coverage",
			family,
			message: `Google Font "${family}" is listed only as unicode-range subsets and no single subset covers ${selected.uncovered.length} code point(s) of the rendered text; the CSS exposes no complete face for this family, so the bundled Noto Sans fallback is used (family parity is not preserved).`,
		});
		return bundledFallback(base);
	}
	const bytes = await loadFontFile(selected.face.url);
	if (!bytes || bytes.byteLength === 0) {
		reportFontDiagnostic({
			code: "google-font-unavailable",
			family,
			message: `Google Font "${family}" (${normalizedStyle} ${normalizedWeight}) file could not be fetched; using the bundled Noto Sans fallback (family parity is not preserved).`,
		});
		return bundledFallback(base);
	}
	return {
		...base,
		bytes,
		source: "google",
		subset: selected.face.url,
		fullFace: isFullFace(selected.face),
		resolved: {
			family,
			weight: resolvedFaceWeight(selected.face),
			style: resolvedStyle,
		},
	};
}

export async function loadFonts({
	families,
}: {
	families: string[];
}): Promise<void> {
	const googleFonts = families.filter((family) => !SYSTEM_FONTS.has(family));
	await Promise.all(googleFonts.map((family) => loadFullFont({ family })));
}
