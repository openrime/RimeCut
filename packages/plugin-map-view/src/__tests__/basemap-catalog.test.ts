import { describe, expect, it } from "bun:test";
import {
	BASEMAP_CATALOG,
	BASEMAP_ORDER,
	DEFAULT_BASEMAP_ID,
	resolveBasemapStyle,
} from "../basemap-catalog";
import type { BasemapId } from "../types";

describe("BASEMAP_CATALOG", () => {
	it("contains an entry for every id in BASEMAP_ORDER", () => {
		for (const id of BASEMAP_ORDER) {
			expect(BASEMAP_CATALOG[id]).toBeDefined();
			expect(BASEMAP_CATALOG[id]!.label.length).toBeGreaterThan(0);
			expect(BASEMAP_CATALOG[id]!.attribution.length).toBeGreaterThan(0);
		}
	});

	it("orders exactly six basemaps", () => {
		// Design §4.1 promises 6 sources. Regression guard so future
		// additions come with a review of the picker UX (may need to
		// switch to a scrollable menu past ~10).
		expect(BASEMAP_ORDER).toHaveLength(6);
	});

	it("has DEFAULT_BASEMAP_ID present in the catalog", () => {
		expect(BASEMAP_CATALOG[DEFAULT_BASEMAP_ID]).toBeDefined();
		expect(BASEMAP_ORDER).toContain(DEFAULT_BASEMAP_ID);
	});

	it("assigns non-empty tileUrls to every raster entry", () => {
		for (const id of BASEMAP_ORDER) {
			const entry = BASEMAP_CATALOG[id]!;
			if (entry.kind === "raster") {
				expect(entry.tileUrls.length).toBeGreaterThan(0);
				for (const url of entry.tileUrls) {
					expect(url).toMatch(/\{z\}/);
					expect(url).toMatch(/\{x\}/);
					expect(url).toMatch(/\{y\}/);
				}
				expect(entry.tileSize).toBeGreaterThan(0);
				expect(entry.maxzoom).toBeGreaterThan(0);
			}
		}
	});
});

describe("resolveBasemapStyle", () => {
	it("returns the styleUrl string for vector basemaps", () => {
		const style = resolveBasemapStyle("openfreemap-liberty");
		expect(typeof style).toBe("string");
		expect(style).toBe("https://tiles.openfreemap.org/styles/liberty");
	});

	it("returns a full StyleSpecification for raster basemaps", () => {
		const style = resolveBasemapStyle("osm-raster");
		expect(typeof style).toBe("object");
		if (typeof style === "string") throw new Error("expected object");
		expect(style.version).toBe(8);
		expect(Object.keys(style.sources)).toContain("osm-raster");
		expect(style.layers).toHaveLength(1);
		expect(style.layers[0]!.type).toBe("raster");
	});

	it("assembles raster tiles matching the catalog entry", () => {
		const style = resolveBasemapStyle("opentopomap");
		if (typeof style === "string") throw new Error("expected object");
		const src = style.sources["opentopomap"]!;
		if (src.type !== "raster") throw new Error("expected raster source");
		expect(src.tiles).toEqual([
			"https://a.tile.opentopomap.org/{z}/{x}/{y}.png",
			"https://b.tile.opentopomap.org/{z}/{x}/{y}.png",
			"https://c.tile.opentopomap.org/{z}/{x}/{y}.png",
		]);
		expect(src.maxzoom).toBe(17);
	});

	it("memoizes raster style objects — same id returns same reference", () => {
		// Identity matters: MapLibre uses `===` on style objects to detect
		// changes. A fresh object every call would trigger a needless
		// setStyle round-trip.
		const a = resolveBasemapStyle("esri-satellite");
		const b = resolveBasemapStyle("esri-satellite");
		expect(a).toBe(b);
	});

	it("never returns undefined for any BasemapId", () => {
		for (const id of BASEMAP_ORDER as readonly BasemapId[]) {
			expect(resolveBasemapStyle(id)).toBeDefined();
		}
	});
});
