import { describe, expect, test } from "bun:test";
import { isEligiblePanoramaVideo } from "../eligibility";
import type { MediaAsset } from "@/lib/media/types";

describe("isEligiblePanoramaVideo", () => {
	test("returns false for non-video elements", () => {
		expect(
			isEligiblePanoramaVideo({
				element: { type: "image", params: { "panorama.fov": 60 } },
			}),
		).toBe(false);
	});

	test("returns true when element has panorama params", () => {
		expect(
			isEligiblePanoramaVideo({
				element: { type: "video", params: { "panorama.fov": 60 } },
			}),
		).toBe(true);
		expect(
			isEligiblePanoramaVideo({
				element: {
					type: "video",
					params: { "panorama.mode": "little-planet" },
				},
			}),
		).toBe(true);
	});

	test("returns true when element already has movements", () => {
		expect(
			isEligiblePanoramaVideo({
				element: { type: "video", params: {}, movements: [{ id: "m1" }] },
			}),
		).toBe(true);
	});

	test("returns true when mediaAsset has panoramic metadata matching contract", () => {
		expect(
			isEligiblePanoramaVideo({
				element: { type: "video", params: {} },
				mediaAsset: {
					id: "a1",
					name: "clip.mp4",
					type: "video",
					panoramic: { projection: "equirectangular" },
				} as unknown as MediaAsset,
			}),
		).toBe(true);

		expect(
			isEligiblePanoramaVideo({
				element: { type: "video", params: {} },
				mediaAsset: {
					id: "a2",
					name: "raw.insv",
					type: "video",
					panoramic: { projection: "fisheye", needsStitching: true },
				} as unknown as MediaAsset,
			}),
		).toBe(true);
	});

	test("returns false for ordinary video without panorama params or metadata", () => {
		expect(
			isEligiblePanoramaVideo({
				element: { type: "video", params: { opacity: 1 } },
				mediaAsset: {
					id: "a3",
					name: "clip.mp4",
					type: "video",
				} as unknown as MediaAsset,
			}),
		).toBe(false);
	});
});
