#!/usr/bin/env node
import { resolve, dirname } from "path";
import { copyFileSync, mkdirSync } from "fs";
import { fileURLToPath } from "url";
import { execSync } from "child_process";
import sharp from "sharp";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const SOURCE = resolve(ROOT, "rimecut-icon.png");
const TAURI_ICONS = resolve(ROOT, "apps/tauri/src-tauri/icons");
const WEB_ICONS = resolve(ROOT, "apps/web/public/icons");
const WEB_PUBLIC = resolve(ROOT, "apps/web/public");

// ── Rounded-corner helpers ──────────────────────────────────
//
// macOS uses a ~22.37% continuous corner radius (superellipse).
// SVG rounded-rect is a circular arc, not a superellipse, but at icon
// sizes the difference is imperceptible. We use 22% of the icon size.
//
// macOS: rounded corners + 80% content padding (HIG requirement).
// All other platforms: rounded corners, NO padding (icon fills canvas).
// Android: square (system applies adaptive icon mask).

const CORNER_RATIO = 0.22;

// macOS HIG: icon content area ~80% of canvas. The source icon is designed
// at full 1024×1024 with its own visual padding, so we do NOT rescale —
// just mask the outer 10% on each side to transparent, then round the corners
// of the remaining 80% content rect.
const CONTENT_RATIO = 0.80;

/**
 * Produce a `size`×`size` icon with rounded corners and transparent padding.
 * macOS HIG: icon content area ~80% of canvas. The mask clips the outer 10%
 * on each side to transparent, then rounds the remaining 80% content rect.
 */
function roundedIconPadded(size) {
  const content = Math.round(size * CONTENT_RATIO);
  const offset = Math.round((size - content) / 2);
  const r = Math.round(content * CORNER_RATIO);
  const mask = Buffer.from(
    `<svg width="${size}" height="${size}">
       <rect x="${offset}" y="${offset}" width="${content}" height="${content}" rx="${r}" ry="${r}" fill="white"/>
     </svg>`
  );
  return sharp(SOURCE)
    .resize(size, size)
    .composite([{ input: mask, blend: "dest-in" }])
    .png();
}

/**
 * Produce a `size`×`size` icon with rounded corners but NO padding.
 * The icon fills the entire canvas; only the corners are clipped.
 * Used for Windows, iOS, web, and all non-macOS platforms.
 */
function roundedIcon(size) {
  const r = Math.round(size * CORNER_RATIO);
  const mask = Buffer.from(
    `<svg width="${size}" height="${size}">
       <rect x="0" y="0" width="${size}" height="${size}" rx="${r}" ry="${r}" fill="white"/>
     </svg>`
  );
  return sharp(SOURCE)
    .resize(size, size)
    .composite([{ input: mask, blend: "dest-in" }])
    .png();
}

/** Resize to `size` without rounding. Returns a sharp pipeline. */
function squareIcon(size) {
  return sharp(SOURCE).resize(size, size).png();
}

// ── Step 1: Generate Tauri icons (two passes) ───────────────
//
// Pass 1: padded+rounded source → `tauri icon` → keep only .icns (macOS).
// Pass 2: full-bleed rounded source → `tauri icon` → overwrites the rest
//         (Windows .ico, Square* PNGs, iOS, generic icon.png, 128x128 etc).
// Android is overwritten with square originals in Step 2.

const PADDED_SOURCE = resolve(ROOT, ".icon-padded-1024.png");
const FULLBLEED_SOURCE = resolve(ROOT, ".icon-fullbleed-1024.png");

console.log("▸ Preparing icon sources (1024×1024) …");
await Promise.all([
  roundedIconPadded(1024).toFile(PADDED_SOURCE),
  roundedIcon(1024).toFile(FULLBLEED_SOURCE),
]);

// Pass 1: padded → .icns for macOS
console.log("▸ Pass 1: generating macOS .icns (padded) …");
execSync(`bunx tauri icon "${PADDED_SOURCE}" -o "${TAURI_ICONS}"`, {
  cwd: resolve(ROOT, "apps/tauri"),
  stdio: "inherit",
});
// Save the macOS .icns before Pass 2 overwrites it
const ICNS_TMP = resolve(ROOT, ".icon-macos.icns");
copyFileSync(resolve(TAURI_ICONS, "icon.icns"), ICNS_TMP);

// Pass 2: full-bleed → everything else (Windows, iOS, generic PNGs)
console.log("▸ Pass 2: generating all other platform icons (full-bleed) …");
execSync(`bunx tauri icon "${FULLBLEED_SOURCE}" -o "${TAURI_ICONS}"`, {
  cwd: resolve(ROOT, "apps/tauri"),
  stdio: "inherit",
});

// Restore macOS .icns from Pass 1
copyFileSync(ICNS_TMP, resolve(TAURI_ICONS, "icon.icns"));
console.log("  ✓ Restored macOS .icns (padded)\n");

// ── Step 2: Overwrite Android icons with square originals ──
//
// Android uses adaptive icons — the system applies its own mask shape.
// The foreground layer must be square with no baked-in rounding.

const ANDROID_DIR = resolve(TAURI_ICONS, "android");
const ANDROID_SPECS = [
  { dir: "mipmap-mdpi", size: 48 },
  { dir: "mipmap-hdpi", size: 72 },
  { dir: "mipmap-xhdpi", size: 96 },
  { dir: "mipmap-xxhdpi", size: 144 },
  { dir: "mipmap-xxxhdpi", size: 192 },
];

console.log("▸ Overwriting Android icons with square originals …");
await Promise.all(
  ANDROID_SPECS.flatMap(({ dir, size }) => {
    const base = resolve(ANDROID_DIR, dir);
    mkdirSync(base, { recursive: true });
    return [
      squareIcon(size)
        .toFile(resolve(base, "ic_launcher.png"))
        .then(() => console.log(`  ✓ ${dir}/ic_launcher.png`)),
      squareIcon(size)
        .toFile(resolve(base, "ic_launcher_foreground.png"))
        .then(() => console.log(`  ✓ ${dir}/ic_launcher_foreground.png`)),
      squareIcon(Math.round(size * 1.08))
        .toFile(resolve(base, "ic_launcher_round.png"))
        .then(() => console.log(`  ✓ ${dir}/ic_launcher_round.png`)),
    ];
  })
);

// ── Step 3: Web icons ──

const WEB_SPECS = [
  // Favicons — small sizes, keep square (rounding is invisible at 16-32px)
  { name: "favicon-16x16.png", size: 16, round: false },
  { name: "favicon-32x32.png", size: 32, round: false },
  { name: "favicon-96x96.png", size: 96, round: true },
  // Android web — square (system handles masking)
  { name: "android-icon-36x36.png", size: 36, round: false },
  { name: "android-icon-48x48.png", size: 48, round: false },
  { name: "android-icon-72x72.png", size: 72, round: false },
  { name: "android-icon-96x96.png", size: 96, round: false },
  { name: "android-icon-144x144.png", size: 144, round: false },
  { name: "android-icon-192x192.png", size: 192, round: false },
  // Apple web — rounded (no system rounding for web clip icons)
  { name: "apple-icon-57x57.png", size: 57, round: true },
  { name: "apple-icon-60x60.png", size: 60, round: true },
  { name: "apple-icon-72x72.png", size: 72, round: true },
  { name: "apple-icon-76x76.png", size: 76, round: true },
  { name: "apple-icon-114x114.png", size: 114, round: true },
  { name: "apple-icon-120x120.png", size: 120, round: true },
  { name: "apple-icon-144x144.png", size: 144, round: true },
  { name: "apple-icon-152x152.png", size: 152, round: true },
  { name: "apple-icon-180x180.png", size: 180, round: true },
  // Microsoft — rounded
  { name: "ms-icon-70x70.png", size: 70, round: true },
  { name: "ms-icon-144x144.png", size: 144, round: true },
  { name: "ms-icon-150x150.png", size: 150, round: true },
  { name: "ms-icon-310x310.png", size: 310, round: true },
];

console.log("\n▸ Generating web icons …");
mkdirSync(WEB_ICONS, { recursive: true });
await Promise.all(
  WEB_SPECS.map(({ name, size, round }) =>
    (round ? roundedIcon(size) : squareIcon(size))
      .toFile(resolve(WEB_ICONS, name))
      .then(() => console.log(`  ✓ ${name}`))
  )
);

console.log("\n▸ Updating web logo & favicon …");
mkdirSync(resolve(WEB_PUBLIC, "logos/rimecut"), { recursive: true });
await roundedIcon(512).toFile(resolve(WEB_PUBLIC, "logos/rimecut/icon.png"));
console.log("  ✓ logos/rimecut/icon.png (rounded)");

// Web favicon.ico — use the full-bleed rounded .ico from Tauri
copyFileSync(
  resolve(TAURI_ICONS, "icon.ico"),
  resolve(WEB_PUBLIC, "favicon.ico")
);
console.log("  ✓ favicon.ico (rounded, full-bleed, from Tauri)");

// Cleanup temp files
const { unlinkSync } = await import("fs");
try { unlinkSync(PADDED_SOURCE); } catch {}
try { unlinkSync(FULLBLEED_SOURCE); } catch {}
try { unlinkSync(ICNS_TMP); } catch {}

console.log("\nDone — all icons regenerated from rimecut-icon.png");
console.log("  macOS: rounded corners + padding (HIG)");
console.log("  Windows/iOS/web: rounded corners, no padding");
console.log("  Android: square (system applies adaptive icon mask)");
