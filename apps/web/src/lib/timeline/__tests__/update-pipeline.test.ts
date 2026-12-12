import { describe, expect, test } from "bun:test";
import type { SceneTracks, VideoElement } from "@/lib/timeline";
import { applyElementUpdate } from "@/lib/timeline/update-pipeline";
import { mediaTime, ZERO_MEDIA_TIME } from "@/lib/wasm";

function buildVideoElement(
	overrides: Partial<VideoElement> = {},
): VideoElement {
	return {
		id: "video-1",
		type: "video",
		name: "Video 1",
		startTime: ZERO_MEDIA_TIME,
		duration: mediaTime({ ticks: 10 }),
		trimStart: ZERO_MEDIA_TIME,
		trimEnd: ZERO_MEDIA_TIME,
		mediaId: "media-1",
		params: {},
		...overrides,
	};
}

function buildTracks(element: VideoElement): SceneTracks {
	return {
		overlay: [],
		main: {
			id: "main-track",
			type: "video",
			name: "Main",
			muted: false,
			hidden: false,
			elements: [element],
		},
		audio: [],
	};
}

describe("applyElementUpdate", () => {
	test("rounds retimed durations back to integer media time", () => {
		const element = buildVideoElement();
		const tracks = buildTracks(element);

		const updatedElement = applyElementUpdate({
			element,
			patch: {
				retime: { rate: 1.5 },
			},
			context: {
				tracks,
				trackId: tracks.main.id,
			},
		});

		expect(updatedElement.duration).toBe(mediaTime({ ticks: 7 }));
		expect(Number.isInteger(updatedElement.duration)).toBe(true);
	});

	test("uses visible source origin and retains curve points outside trims", () => {
		const element = buildVideoElement({
			trimStart: mediaTime({ ticks: 100 }),
			trimEnd: mediaTime({ ticks: 100 }),
			sourceDuration: mediaTime({ ticks: 400 }),
			duration: mediaTime({ ticks: 200 }),
		});
		const retime: NonNullable<VideoElement["retime"]> = {
			mode: "curve",
			points: [
				{
					id: "before",
					sourceTime: ZERO_MEDIA_TIME,
					rate: 0.5,
					segmentToNext: "step",
					tangentMode: "auto",
				},
				{
					id: "inside",
					sourceTime: mediaTime({ ticks: 100 }),
					rate: 2,
					segmentToNext: "step",
					tangentMode: "auto",
				},
				{
					id: "after",
					sourceTime: mediaTime({ ticks: 350 }),
					rate: 4,
					segmentToNext: "step",
					tangentMode: "auto",
				},
			],
		};
		const updated = applyElementUpdate({
			element,
			patch: { retime },
			context: { tracks: buildTracks(element), trackId: "main-track" },
		}) as VideoElement;
		expect(updated.duration).toBe(mediaTime({ ticks: 100 }));
		expect(updated.trimStart).toBe(element.trimStart);
		expect(updated.trimEnd).toBe(element.trimEnd);
		expect(updated.startTime).toBe(element.startTime);
		expect(
			updated.retime?.mode === "curve" &&
				updated.retime.points.map((point) => point.id),
		).toEqual(["before", "inside", "after"]);
	});
});
