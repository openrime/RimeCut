import { describe, expect, test } from "bun:test";
import type { SceneTracks } from "@/lib/timeline/types";
import { hasRenderableProjectCover } from "../project-manager";

const visual = {
	id: "visual",
	name: "Visual",
	type: "video",
	mediaId: "media",
	startTime: 0,
	duration: 1_000_000,
	trimStart: 0,
	trimEnd: 0,
	params: {},
} as const;

function tracks(elements: SceneTracks["main"]["elements"]): SceneTracks {
	return {
		main: {
			id: "main",
			name: "Main",
			type: "video",
			muted: false,
			hidden: false,
			elements,
		},
		overlay: [],
		audio: [],
	};
}

describe("hasRenderableProjectCover", () => {
	test("rejects a gray or gap-like frame when a visual should resolve", () => {
		expect(
			hasRenderableProjectCover({
				tracks: tracks([visual as never]),
				time: 500_000,
				resolvedItemCount: 0,
				resolvedTextureCount: 0,
			}),
		).toBe(false);
	});

	test("rejects a descriptor whose visual textures are not ready", () => {
		expect(
			hasRenderableProjectCover({
				tracks: tracks([visual as never]),
				time: 500_000,
				resolvedItemCount: 1,
				resolvedTextureCount: 0,
			}),
		).toBe(false);
	});

	test("accepts a full-scene frame and true empty scene", () => {
		expect(
			hasRenderableProjectCover({
				tracks: tracks([visual as never]),
				time: 500_000,
				resolvedItemCount: 2,
				resolvedTextureCount: 2,
			}),
		).toBe(true);
		expect(
			hasRenderableProjectCover({
				tracks: tracks([]),
				time: 0,
				resolvedItemCount: 0,
				resolvedTextureCount: 0,
			}),
		).toBe(true);
	});
});
