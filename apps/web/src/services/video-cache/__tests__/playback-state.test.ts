import { describe, expect, test } from "bun:test";
import { syncProducerPlaybackState } from "../playback-state";

describe("VideoCache producer playback state", () => {
	test("starts a lazily-created producer in the current playing state", () => {
		const states: string[] = [];
		syncProducerPlaybackState({
			producer: { setState: (state) => states.push(state) },
			playbackActive: true,
		});
		expect(states).toEqual(["playing"]);
	});

	test("keeps a lazily-created paused producer paused", () => {
		const states: string[] = [];
		syncProducerPlaybackState({
			producer: { setState: (state) => states.push(state) },
			playbackActive: false,
		});
		expect(states).toEqual(["paused"]);
	});
});
