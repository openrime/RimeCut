import { expect, test } from "bun:test";
import {
	TrackingAutoBakeSession,
	type TrackingBakeTarget,
} from "./tracking-auto-bake-session";

const target = (
	elementId: string,
	applyMode: TrackingBakeTarget["applyMode"] = "position",
): TrackingBakeTarget => ({
	trackId: "main",
	elementId,
	applyMode,
});

test("auto bake emits one session when playback stops", () => {
	const session = new TrackingAutoBakeSession();
	expect(
		session.update({ isPlaying: true, target: target("clip") }),
	).toBeNull();
	expect(session.update({ isPlaying: false, target: target("clip") })).toEqual(
		target("clip"),
	);
	expect(
		session.update({ isPlaying: false, target: target("clip") }),
	).toBeNull();
});

test("auto bake emits the old session when selection changes during playback", () => {
	const session = new TrackingAutoBakeSession();
	session.update({ isPlaying: true, target: target("clip-a", "scale") });
	expect(
		session.update({ isPlaying: true, target: target("clip-b", "all") }),
	).toEqual(target("clip-a", "scale"));
	expect(
		session.update({ isPlaying: false, target: target("clip-b", "all") }),
	).toEqual(target("clip-b", "all"));
});

test("auto bake ignores playback without a tracking target", () => {
	const session = new TrackingAutoBakeSession();
	expect(session.update({ isPlaying: true, target: null })).toBeNull();
	expect(session.update({ isPlaying: false, target: null })).toBeNull();
});

test("auto bake finalizes an active session exactly once on teardown", () => {
	const session = new TrackingAutoBakeSession();
	session.update({ isPlaying: true, target: target("clip") });
	expect(session.finish()).toEqual(target("clip"));
	expect(session.finish()).toBeNull();
});
