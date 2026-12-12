import { expect, test } from "bun:test";
import { resolveElementsWithTracks } from "../timeline-manager";
import type { SceneTracks, TimelineElement } from "@/lib/timeline";

const video = (id: string): TimelineElement =>
	({
		id,
		type: "video",
		name: id,
		mediaId: `${id}-media`,
		startTime: 0,
		duration: 120_000,
		trimStart: 0,
		trimEnd: 0,
		params: {},
	} as TimelineElement);

const tracks = {
	overlay: [
		{
			id: "new-track",
			type: "video",
			name: "Moved video track",
			elements: [video("clip")],
		},
	],
	main: {
		id: "main-track",
		type: "video",
		name: "Main",
		elements: [],
	},
	audio: [],
} as unknown as SceneTracks;

test("resolves a selected element after its track id changes", () => {
	const resolved = resolveElementsWithTracks({
		tracks,
		elements: [{ trackId: "old-track", elementId: "clip" }],
	});

	expect(resolved).toHaveLength(1);
	expect(resolved[0]).toMatchObject({
		track: { id: "new-track" },
		element: { id: "clip" },
	});
});

test("prefers the selected track when the element id is duplicated", () => {
	const duplicate = {
		...tracks,
		main: {
			...tracks.main,
			elements: [video("clip")],
		},
	} as SceneTracks;

	const resolved = resolveElementsWithTracks({
		tracks: duplicate,
		elements: [{ trackId: "main-track", elementId: "clip" }],
	});

	expect(resolved[0]?.track.id).toBe("main-track");
});
