import { describe, expect, test } from "bun:test";
import { calculateExportDimensions } from "./dimensions";

describe("calculateExportDimensions", () => {
	test("anchors standard preset width for 2:1 panoramic canvases", () => {
		expect(
			calculateExportDimensions({
				resolutionHeight: 720,
				renderWidth: 3840,
				renderHeight: 1920,
			}),
		).toEqual({ width: 1280, height: 640 });
		expect(
			calculateExportDimensions({
				resolutionHeight: 1080,
				renderWidth: 3840,
				renderHeight: 1920,
			}),
		).toEqual({ width: 1920, height: 960 });
		expect(
			calculateExportDimensions({
				resolutionHeight: 1440,
				renderWidth: 3840,
				renderHeight: 1920,
			}),
		).toEqual({ width: 2560, height: 1280 });
		expect(
			calculateExportDimensions({
				resolutionHeight: 2160,
				renderWidth: 7680,
				renderHeight: 3840,
			}),
		).toEqual({ width: 3840, height: 1920 });
		expect(
			calculateExportDimensions({
				resolutionHeight: 4320,
				renderWidth: 7680,
				renderHeight: 3840,
			}),
		).toEqual({ width: 7680, height: 3840 });
	});

	test("preserves height-fixed dimensions for 16:9 and narrower canvases", () => {
		expect(
			calculateExportDimensions({
				resolutionHeight: 2160,
				renderWidth: 1920,
				renderHeight: 1080,
			}),
		).toEqual({ width: 3840, height: 2160 });
		expect(
			calculateExportDimensions({
				resolutionHeight: 4320,
				renderWidth: 1920,
				renderHeight: 1080,
			}),
		).toEqual({ width: 7680, height: 4320 });
		expect(
			calculateExportDimensions({
				resolutionHeight: 1080,
				renderWidth: 1080,
				renderHeight: 1920,
			}),
		).toEqual({ width: 608, height: 1080 });
	});
});
