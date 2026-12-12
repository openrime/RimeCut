import { describe, expect, it } from "bun:test";
import { detectPanoramic } from "../detection";

describe("detectPanoramic", () => {
	it("detects equirectangular 2:1 ratio", () => {
		expect(detectPanoramic(5760, 2880)).toEqual({
			projection: "equirectangular",
		});
		expect(detectPanoramic(3840, 1920)).toEqual({
			projection: "equirectangular",
		});
		expect(detectPanoramic(7680, 3840)).toEqual({
			projection: "equirectangular",
		});
	});

	it("rejects standard 16:9 video", () => {
		expect(detectPanoramic(1920, 1080)).toBeUndefined();
		expect(detectPanoramic(3840, 2160)).toBeUndefined();
	});

	it("rejects 1:1 square video without extension", () => {
		expect(detectPanoramic(3840, 3840)).toBeUndefined();
	});

	it("rejects 4:3 video", () => {
		expect(detectPanoramic(1440, 1080)).toBeUndefined();
	});

	it("handles zero dimensions", () => {
		expect(detectPanoramic(0, 0)).toBeUndefined();
		expect(detectPanoramic(1920, 0)).toBeUndefined();
		expect(detectPanoramic(0, 1080)).toBeUndefined();
	});

	it("accepts near-2:1 ratios within tolerance", () => {
		expect(detectPanoramic(5760, 2900)).toEqual({
			projection: "equirectangular",
		});
		expect(detectPanoramic(5760, 2860)).toEqual({
			projection: "equirectangular",
		});
	});

	it("rejects ratios outside tolerance", () => {
		expect(detectPanoramic(5760, 2500)).toBeUndefined();
		expect(detectPanoramic(5760, 3200)).toBeUndefined();
	});

	it("detects .insv files as Insta360 fisheye", () => {
		expect(
			detectPanoramic(2880, 2880, "VID_20240101_120000_00_001.insv"),
		).toEqual({
			projection: "fisheye",
			needsStitching: true,
			sourceDevice: "insta360",
			trackCount: 2,
		});
	});

	it("detects .osv files as DJI fisheye", () => {
		expect(detectPanoramic(3840, 3840, "DJI_20240101_120000.osv")).toEqual({
			projection: "fisheye",
			needsStitching: true,
			sourceDevice: "dji",
			trackCount: 2,
		});
	});

	it("detects .360 files as GoPro fisheye", () => {
		expect(detectPanoramic(2272, 2272, "GS010001.360")).toEqual({
			projection: "fisheye",
			needsStitching: true,
			sourceDevice: "gopro",
			trackCount: 2,
		});
	});

	it("does not claim unhandled extensions by default", () => {
		expect(detectPanoramic(2880, 2880, "clip.unknown")).toBeUndefined();
		expect(detectPanoramic(2880, 2880, "clip.xyz")).toBeUndefined();
	});

	it("extension detection is case-insensitive", () => {
		expect(detectPanoramic(2880, 2880, "video.INSV")).toEqual({
			projection: "fisheye",
			needsStitching: true,
			sourceDevice: "insta360",
			trackCount: 2,
		});
	});

	it("extension takes precedence over aspect ratio", () => {
		const result = detectPanoramic(5760, 2880, "video.insv");
		expect(result?.projection).toBe("fisheye");
		expect(result?.needsStitching).toBe(true);
	});
});
