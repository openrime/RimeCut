import { describe, expect, it } from "bun:test";
import { sceneWithTracks, videoElement } from "@/test-utils/factories";
import {
	forceTrackingParams,
	resolveNormalTrackingFrameSize,
	TRACKING_FRAME_HEIGHT,
	TRACKING_FRAME_WIDTH,
} from "../tracking-frame-params";

describe("forceTrackingParams", () => {
	it("isolates the selected panorama and forces canonical tracking params", () => {
		const selected = videoElement({
			mediaId: "panorama",
			params: {
				"panorama.mode": "little-planet",
				"panorama.pan": 40,
				"panorama.tilt": -12,
				"panorama.roll": 7,
				"transform.positionX": 0.2,
				"gyro.enabled": true,
				"gyro.fusionMethod": "vqf",
				"gyro.rollingShutterEnabled": true,
			},
		});
		const other = videoElement({ mediaId: "other" });
		const tracks = {
			...sceneWithTracks({
				mainElements: [other, selected],
			}).tracks,
		};

		const result = forceTrackingParams(tracks, "panorama", selected.id);

		expect(result.overlay).toEqual([]);
		expect(result.audio).toEqual([]);
		expect(result.main.elements).toHaveLength(1);
		expect(result.main.elements[0]?.params).toMatchObject({
			// Gyro chain must be inherited verbatim so the forced ERP frame is
			// rendered through the same stabilization the preview leg shows.
			"gyro.enabled": true,
			"gyro.fusionMethod": "vqf",
			"gyro.rollingShutterEnabled": true,
			"panorama.stitchMode": "direct",
			"panorama.mode": "erp",
			"panorama.pan": 0,
			"panorama.tilt": 0,
			"panorama.roll": 0,
			"transform.positionX": 0.5,
			"transform.positionY": 0.5,
			"transform.scaleX": 1,
			"transform.scaleY": 1,
			"transform.rotate": 0,
		});
	});
});

describe("tracking frame constants", () => {
	it("uses the canonical 640×320 panoramic tracking geometry", () => {
		expect(TRACKING_FRAME_WIDTH).toBe(640);
		expect(TRACKING_FRAME_HEIGHT).toBe(320);
	});
});

describe("normal tracking frame dimensions", () => {
	it("bounds landscape and portrait frames without upscaling", () => {
		expect(resolveNormalTrackingFrameSize(3840, 2160)).toEqual({
			width: 640,
			height: 360,
		});
		expect(resolveNormalTrackingFrameSize(1080, 1920)).toEqual({
			width: 360,
			height: 640,
		});
		expect(resolveNormalTrackingFrameSize(320, 180)).toEqual({
			width: 320,
			height: 180,
		});
	});
});
