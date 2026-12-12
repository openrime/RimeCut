import { describe, expect, test } from "bun:test";
import type { SceneTracks, VideoElement } from "@/lib/timeline/types";
import { mediaTimeFromSeconds, mediaTimeToSeconds } from "@/lib/wasm";
import { chooseProjectCoverTime } from "../project-cover-time";

const fps = { numerator: 30, denominator: 1 };
const video = (
	id: string,
	startTime: number,
	duration: number,
	hidden = false,
): VideoElement => ({
	id,
	name: id,
	type: "video",
	mediaId: id,
	startTime: mediaTimeFromSeconds({ seconds: startTime }),
	duration: mediaTimeFromSeconds({ seconds: duration }),
	trimStart: mediaTimeFromSeconds({ seconds: 0 }),
	trimEnd: mediaTimeFromSeconds({ seconds: 0 }),
	params: {},
	hidden,
});
const tracks = (elements: VideoElement[]): SceneTracks => ({
	main: {
		id: "main",
		name: "Main",
		type: "video",
		elements,
		muted: false,
		hidden: false,
	},
	overlay: [],
	audio: [],
});

describe("chooseProjectCoverTime", () => {
	test("keeps visual playhead and moves gap playhead to a visible frame", () => {
		expect(
			mediaTimeToSeconds({
				time: chooseProjectCoverTime({
					tracks: tracks([video("a", 0, 3)]),
					currentTime: mediaTimeFromSeconds({ seconds: 2 }),
					lastFrameTime: mediaTimeFromSeconds({ seconds: 3 }),
					fps,
				}),
			}),
		).toBe(2);
		const result = chooseProjectCoverTime({
			tracks: tracks([video("a", 0, 3), video("b", 5, 1)]),
			currentTime: mediaTimeFromSeconds({ seconds: 4.933 }),
			lastFrameTime: mediaTimeFromSeconds({ seconds: 6 }),
			fps,
		});
		expect(mediaTimeToSeconds({ time: result })).toBeCloseTo(5 + 1 / 30, 5);
	});

	test("ignores hidden visual clips", () => {
		const result = chooseProjectCoverTime({
			tracks: tracks([video("hidden", 4, 1, true), video("visible", 8, 2)]),
			currentTime: mediaTimeFromSeconds({ seconds: 4.5 }),
			lastFrameTime: mediaTimeFromSeconds({ seconds: 10 }),
			fps,
		});
		expect(mediaTimeToSeconds({ time: result })).toBeCloseTo(8 + 1 / 30, 5);
	});
});
