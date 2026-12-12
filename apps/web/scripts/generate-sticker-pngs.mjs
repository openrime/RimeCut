#!/usr/bin/env node
/**
 * Rasterize sticker SVGs to PNG for Worker-side consumption.
 *
 * Why: `createImageBitmap` on an SVG blob throws InvalidStateError in
 * Chromium/WebView2 (SVG decoding is not supported there). The main
 * thread decodes stickers via `new Image()` (SVG-capable), but the
 * Worker preview / export compositor path needs raster formats. This
 * script mirrors every sticker SVG under public/ into a sibling `.png`
 * (512px, transparent) so `loadStickerSource` can swap the extension
 * in Worker contexts.
 *
 * Run: `bun run gen:sticker-png` (idempotent; re-run when SVGs change).
 */
import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve, dirname, join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const STICKER_DIRS = ["flags", "shapes", "stickers"];

const SIZE = 512;

let converted = 0;
let skipped = 0;
for (const dir of STICKER_DIRS) {
	const abs = resolve(ROOT, "public", dir);
	let entries;
	try {
		entries = await readdir(abs);
	} catch {
		continue;
	}
	const svgs = entries.filter((name) => name.endsWith(".svg"));
	await mkdir(join(abs, "png"), { recursive: true });
	for (const name of svgs) {
		const src = join(abs, name);
		const out = join(abs, "png", name.replace(/\.svg$/, ".png"));
		try {
			await sharp(await readFile(src), { density: 96 })
				.resize(SIZE, SIZE, {
					fit: "contain",
					background: { r: 0, g: 0, b: 0, alpha: 0 },
				})
				.png()
				.toFile(out);
			converted += 1;
		} catch (error) {
			skipped += 1;
			console.warn(`  ! ${dir}/${name}: ${error.message}`);
		}
	}
	console.log(`▸ ${dir}: ${svgs.length} SVGs processed`);
}
console.log(`Done — ${converted} PNGs written, ${skipped} failed`);
