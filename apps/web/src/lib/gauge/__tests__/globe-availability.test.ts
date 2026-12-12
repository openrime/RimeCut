import { describe, expect, test } from "bun:test";
import {
	checkGlobeAnchorAvailability,
	isGlobeAvailable,
	isPanoramaVideo,
} from "../globe-availability";
import type { TimelineTrack, VideoElement } from "@/lib/timeline/types";

function makeVideo(overrides: Partial<VideoElement>): VideoElement {
	return {
		id: "v1",
		name: "video",
		type: "video",
		mediaId: "m1",
		startTime: 0 as never,
		duration: 1000 as never,
		trimStart: 0 as never,
		trimEnd: 0 as never,
		params: { "panorama.mode": "little-planet" },
		...overrides,
	};
}

function makeTracks(videos: VideoElement[]): TimelineTrack[] {
	return [
		{
			id: "t1",
			type: "video",
			name: "Main",
			elements: videos,
			hidden: false,
			muted: false,
		},
	];
}

describe("globe availability", () => {
	test("returns missing when sourceElementId is not provided or video does not exist", () => {
		const tracks = makeTracks([makeVideo({ id: "v1" })]);
		expect(
			checkGlobeAnchorAvailability({ tracks, sourceElementId: undefined })
				.status,
		).toBe("missing");
		expect(
			checkGlobeAnchorAvailability({ tracks, sourceElementId: "v2" }).status,
		).toBe("missing");
	});

	test("returns out_of_range when current time is outside source video duration", () => {
		const video = makeVideo({
			id: "v1",
			startTime: 100 as never,
			duration: 500 as never,
		});
		const tracks = makeTracks([video]);
		expect(
			checkGlobeAnchorAvailability({
				tracks,
				sourceElementId: "v1",
				time: 50,
			}).status,
		).toBe("out_of_range");
		expect(
			checkGlobeAnchorAvailability({
				tracks,
				sourceElementId: "v1",
				time: 600,
			}).status,
		).toBe("out_of_range");
		expect(
			checkGlobeAnchorAvailability({
				tracks,
				sourceElementId: "v1",
				time: 250,
			}).status,
		).toBe("ready");
	});

	test("returns not_panoramic when video has no panorama mode or metadata", () => {
		const normalVideo = makeVideo({ id: "v1", params: {} });
		const tracks = makeTracks([normalVideo]);
		expect(
			checkGlobeAnchorAvailability({
				tracks,
				sourceElementId: "v1",
				assets: [{ id: "m1" }],
			}).status,
		).toBe("not_panoramic");
	});

	test("returns erp when source panorama video is in ERP projection mode", () => {
		const erpVideo = makeVideo({
			id: "v1",
			params: { "panorama.mode": "erp" },
		});
		const tracks = makeTracks([erpVideo]);
		expect(
			checkGlobeAnchorAvailability({
				tracks,
				sourceElementId: "v1",
				time: 100,
			}).status,
		).toBe("erp");
	});

	test("returns ready and exposes anchor when source is an active non-ERP panorama video", () => {
		const panoVideo = makeVideo({
			id: "v1",
			params: { "panorama.mode": "little-planet" },
			startTime: 0 as never,
			duration: 1000 as never,
		});
		const tracks = makeTracks([panoVideo]);
		const res = checkGlobeAnchorAvailability({
			tracks,
			sourceElementId: "v1",
			time: 500,
		});
		expect(res.status).toBe("ready");
		expect(res.anchor?.id).toBe("v1");
		expect(isGlobeAvailable(res.status)).toBe(true);
		expect(isGlobeAvailable("erp")).toBe(false);
		expect(isGlobeAvailable("missing")).toBe(false);
	});

	test("isPanoramaVideo detects panorama by mode, stitchMode, or asset metadata", () => {
		expect(
			isPanoramaVideo({
				type: "video",
				params: { "panorama.mode": "little-planet" },
			}),
		).toBe(true);
		expect(
			isPanoramaVideo({
				type: "video",
				params: { "panorama.stitchMode": "direct" },
			}),
		).toBe(true);
		expect(
			isPanoramaVideo(
				{ type: "video", params: {} },
				{ panoramic: { sourceDevice: "insta360" } },
			),
		).toBe(true);
		expect(isPanoramaVideo({ type: "video", params: {} }, {})).toBe(false);
		expect(isPanoramaVideo({ type: "image", params: {} })).toBe(false);
	});
});
