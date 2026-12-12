import { describe, expect, it } from "bun:test";
import type { MediaAsset } from "@/lib/media/types";
import { resolvePanoramaSourceModel } from "../panorama-source-model";

function mediaAsset(overrides: Record<string, unknown>): MediaAsset {
	const file = new File([], "VID_20260915_063510_7902.RIMV");
	return {
		id: "asset-1",
		name: file.name,
		type: "video",
		size: 1024,
		lastModified: 0,
		source: { kind: "file", file },
		...overrides,
	};
}

function perLens(fx: number, xi: number, alpha?: number) {
	return {
		fx,
		fy: fx,
		cx: 720,
		cy: 720,
		xi,
		...(alpha !== undefined ? { alpha } : {}),
		radialDistortion: [0.01, -0.02],
		tangentialDistortion: [],
		calibWidth: 1440,
		calibHeight: 1440,
	};
}

const rimelynxPanoramic = {
	projection: "fisheye",
	needsStitching: true,
	sourceDevice: "rimelynx",
};

describe("resolvePanoramaSourceModel", () => {
	it("resolves a rimelynx dual-fisheye asset to the equidistant parity", () => {
		// Regression: this exact asset shape previously returned
		// "equirectangular" because the helper passed the `panoramic`
		// sub-object where the whole asset record was expected, flipping the
		// pan sign and drifting bboxes against the rendered frame.
		const asset = mediaAsset({ panoramic: rimelynxPanoramic });
		expect(resolvePanoramaSourceModel(asset)).toBe("equidistant");
	});

	it("returns equirectangular parity for plain ERP footage", () => {
		const asset = mediaAsset({
			name: "walk.mp4",
			width: 3840,
			height: 1920,
		});
		expect(resolvePanoramaSourceModel(asset)).toBe("equirectangular");
	});

	it("resolves an embedded double-sphere calibration", () => {
		const asset = mediaAsset({
			panoramic: rimelynxPanoramic,
			gyro: {
				dualLensCalibration: {
					projectionModel: "double-sphere",
					primary: {
						...perLens(681.5, -0.1246, 0.5654),
						calibWidth: 2880,
						calibHeight: 2880,
					},
					secondary: {
						...perLens(681.2, -0.125, 0.566),
						calibWidth: 2880,
						calibHeight: 2880,
					},
					secondaryToPrimaryQ: [-0.008, -0.001, 0.999, -0.017],
					primaryWorldToCameraQ: [1, 0, 0, 0],
					secondaryWorldToCameraQ: [-0.008, -0.001, 0.999, -0.017],
				},
			},
		});
		expect(resolvePanoramaSourceModel(asset)).toBe("double-sphere");
	});

	it("resolves an embedded mei calibration", () => {
		const asset = mediaAsset({
			panoramic: rimelynxPanoramic,
			gyro: {
				dualLensCalibration: {
					projectionModel: "mei",
					primary: perLens(500, 0.35),
					secondary: perLens(498, 0.34),
					secondaryToPrimaryQ: [1, 0, 0, 0],
				},
			},
		});
		expect(resolvePanoramaSourceModel(asset)).toBe("mei");
	});

	it("uses the committed online calibration instead of source telemetry", () => {
		const online = {
			projectionModel: "double-sphere",
			primary: {
				...perLens(681.5, -0.1246, 0.5654),
				calibWidth: 2880,
				calibHeight: 2880,
			},
			secondary: {
				...perLens(681.2, -0.125, 0.566),
				calibWidth: 2880,
				calibHeight: 2880,
			},
			secondaryToPrimaryQ: [-0.008, -0.001, 0.999, -0.017],
			primaryWorldToCameraQ: [1, 0, 0, 0],
			secondaryWorldToCameraQ: [0, 0, 1, 0],
		};
		const asset = mediaAsset({
			panoramic: rimelynxPanoramic,
			gyro: {
				dualLensCalibration: {
					projectionModel: "mei",
					primary: perLens(500, 0.35),
					secondary: perLens(498, 0.34),
					secondaryToPrimaryQ: [1, 0, 0, 0],
				},
			},
			onlinePanoramaCalibration: {
				version: 1,
				calibration: online,
				updatedAt: 1,
				sourceTime: 0,
				algorithmId: "test/v1",
			},
		});
		expect(resolvePanoramaSourceModel(asset)).toBe("double-sphere");
	});

	it("falls back to equirectangular when no metadata is present", () => {
		expect(resolvePanoramaSourceModel(null)).toBe("equirectangular");
	});
});
