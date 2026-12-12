import { describe, expect, test } from "bun:test";
import {
	calculateExportVideoBitrate,
	formatExportBitrateMbps,
} from "./bitrate";

const fps = (numerator: number, denominator = 1) => ({
	numerator,
	denominator,
});

describe("calculateExportVideoBitrate", () => {
	test("uses codec-specific 4K DCI 30 fps anchors", () => {
		expect(
			calculateExportVideoBitrate({
				codec: "avc",
				quality: "efficient",
				width: 4096,
				height: 2160,
				fps: fps(30),
			}),
		).toBe(30_000_000);
		expect(
			calculateExportVideoBitrate({
				codec: "avc",
				quality: "balanced",
				width: 4096,
				height: 2160,
				fps: fps(30),
			}),
		).toBe(60_000_000);
		expect(
			calculateExportVideoBitrate({
				codec: "avc",
				quality: "high",
				width: 4096,
				height: 2160,
				fps: fps(30),
			}),
		).toBe(100_000_000);
		expect(
			calculateExportVideoBitrate({
				codec: "hevc",
				quality: "efficient",
				width: 4096,
				height: 2160,
				fps: fps(30),
			}),
		).toBe(24_000_000);
		expect(
			calculateExportVideoBitrate({
				codec: "hevc",
				quality: "balanced",
				width: 4096,
				height: 2160,
				fps: fps(30),
			}),
		).toBe(50_000_000);
		expect(
			calculateExportVideoBitrate({
				codec: "hevc",
				quality: "high",
				width: 4096,
				height: 2160,
				fps: fps(30),
			}),
		).toBe(80_000_000);
	});

	test("uses shared 8K UHD 30 fps anchors and caps larger frames", () => {
		for (const codec of ["avc", "hevc"] as const) {
			expect(
				calculateExportVideoBitrate({
					codec,
					quality: "efficient",
					width: 7680,
					height: 4320,
					fps: fps(30),
				}),
			).toBe(60_000_000);
			expect(
				calculateExportVideoBitrate({
					codec,
					quality: "balanced",
					width: 7680,
					height: 4320,
					fps: fps(30),
				}),
			).toBe(120_000_000);
			expect(
				calculateExportVideoBitrate({
					codec,
					quality: "high",
					width: 8192,
					height: 4320,
					fps: fps(30),
				}),
			).toBe(180_000_000);
		}
	});

	test("uses a 0.75 power curve below 4K and pixel interpolation through 8K", () => {
		const below4k = calculateExportVideoBitrate({
			codec: "avc",
			quality: "high",
			width: 1920,
			height: 1080,
			fps: fps(30),
		});
		expect(below4k).toBe(33_700_000);

		const midpointPixels = ((4096 * 2160 + 7680 * 4320) / 2) | 0;
		const interpolated = calculateExportVideoBitrate({
			codec: "hevc",
			quality: "high",
			width: midpointPixels,
			height: 1,
			fps: fps(30),
		});
		expect(interpolated).toBe(130_000_000);
	});

	test("scales by exact frame rate square root and rounds to 100 kbps", () => {
		expect(
			calculateExportVideoBitrate({
				codec: "hevc",
				quality: "high",
				width: 4096,
				height: 2160,
				fps: fps(60_000, 1001),
			}),
		).toBe(113_100_000);
		expect(
			calculateExportVideoBitrate({
				codec: "hevc",
				quality: "high",
				width: 4096,
				height: 2160,
				fps: fps(24),
			}),
		).toBe(71_600_000);
	});

	test("enforces a 1 Mbps floor and formats Mbps", () => {
		const bitrate = calculateExportVideoBitrate({
			codec: "hevc",
			quality: "efficient",
			width: 16,
			height: 16,
			fps: fps(24),
		});
		expect(bitrate).toBe(1_000_000);
		expect(formatExportBitrateMbps(113_100_000)).toBe("113.1");
	});
});
