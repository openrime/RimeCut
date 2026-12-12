import { describe, expect, test } from "bun:test";
import {
	checkGlobeAnchorAvailability,
	isGlobeAvailable,
	getGlobeHiddenReason,
} from "./globe-availability";
import type { TimelineTrack, VideoElement } from "@/lib/timeline/types";
import { ticks } from "@/test-utils/factories";
function mockVideoElement(overrides: Partial<VideoElement> = {}): VideoElement {
	return {
		id: "anchor-1",
		type: "video",
		name: "Anchor Video",
		startTime: ticks(120_000), // 1.0s
		duration: ticks(600_000), // 5.0s (ends at 6.0s == 720_000 ticks)
		trimStart: ticks(0),
		trimEnd: ticks(600_000),
		mediaId: "media-1",
		params: {
			"panorama.mode": "little-planet",
			"panorama.fov": 60,
		},
		...overrides,
	} as VideoElement;
}

function mockTracks(video: VideoElement): TimelineTrack[] {
	return [
		{
			id: "main-track",
			type: "video",
			name: "Main",
			elements: [video],
			muted: false,
			hidden: false,
		},
	];
}

describe("globe-availability", () => {
	test("returns missing when sourceElementId is omitted", () => {
		const video = mockVideoElement();
		const tracks = mockTracks(video);
		const check = checkGlobeAnchorAvailability({
			tracks,
			sourceElementId: undefined,
			time: 240_000,
		});
		expect(check.status).toBe("missing");
		expect(isGlobeAvailable(check)).toBe(false);
		expect(getGlobeHiddenReason(check)).toBe("missing");
	});

	test("returns missing when sourceElementId does not match any track element", () => {
		const video = mockVideoElement();
		const tracks = mockTracks(video);
		const check = checkGlobeAnchorAvailability({
			tracks,
			sourceElementId: "nonexistent",
			time: 240_000,
		});
		expect(check.status).toBe("missing");
		expect(isGlobeAvailable(check)).toBe(false);
	});

	test("returns out_of_range when time is before or after anchor active range", () => {
		const video = mockVideoElement({
			startTime: ticks(120_000),
			duration: ticks(240_000),
		});
		const tracks = mockTracks(video);

		const beforeCheck = checkGlobeAnchorAvailability({
			tracks,
			sourceElementId: "anchor-1",
			time: 60_000,
		});
		expect(beforeCheck.status).toBe("out_of_range");
		expect(isGlobeAvailable(beforeCheck)).toBe(false);

		const afterCheck = checkGlobeAnchorAvailability({
			tracks,
			sourceElementId: "anchor-1",
			time: 400_000,
		});
		expect(afterCheck.status).toBe("out_of_range");
		expect(isGlobeAvailable(afterCheck)).toBe(false);
	});

	test("returns not_panoramic when anchor video is an ordinary non-panoramic clip", () => {
		const video = mockVideoElement({
			params: { opacity: 1 },
		});
		const tracks = mockTracks(video);
		const check = checkGlobeAnchorAvailability({
			tracks,
			sourceElementId: "anchor-1",
			time: 240_000,
		});
		expect(check.status).toBe("not_panoramic");
		expect(isGlobeAvailable(check)).toBe(false);
	});

	test("returns erp when anchor panorama.mode is erp", () => {
		const video = mockVideoElement({
			params: {
				"panorama.mode": "erp",
				"panorama.fov": 60,
			},
		});
		const tracks = mockTracks(video);
		const check = checkGlobeAnchorAvailability({
			tracks,
			sourceElementId: "anchor-1",
			time: 240_000,
		});
		expect(check.status).toBe("erp");
		expect(isGlobeAvailable(check)).toBe(false);
		expect(getGlobeHiddenReason(check)).toBe("erp");
	});

	test("returns ready when anchor is panoramic, within time, and mode is not erp", () => {
		const video = mockVideoElement({
			params: {
				"panorama.mode": "little-planet",
				"panorama.fov": 90,
			},
		});
		const tracks = mockTracks(video);
		const check = checkGlobeAnchorAvailability({
			tracks,
			sourceElementId: "anchor-1",
			time: 240_000,
		});
		expect(check.status).toBe("ready");
		expect(isGlobeAvailable(check)).toBe(true);
		expect(getGlobeHiddenReason(check)).toBeUndefined();
		expect(check.anchor?.id).toBe("anchor-1");
	});
});
