import { describe, expect, test } from "bun:test";
import type { TemplateClipElement, VideoTrack } from "@/lib/timeline/types";
import { mediaTime, type MediaTime } from "@/lib/wasm";
import { resolveTransitionsAtTime } from "./resolve";

const t = (ticks: number): MediaTime => mediaTime({ ticks });

function templateClip(id: string): TemplateClipElement {
	return {
		type: "template-clip",
		id,
		name: id,
		templateId: `${id}-template`,
		templateScene: {} as TemplateClipElement["templateScene"],
		templateMeta: {
			name: id,
			thumbnail: "",
			editableTexts: [],
			replaceableMedia: [],
		},
		textOverrides: {},
		mediaOverrides: {},
		duration: t(100),
		startTime: t(100),
		trimStart: t(0),
		trimEnd: t(0),
		params: {},
	};
}

describe("resolveTransitionsAtTime", () => {
	test("resolves a transition whose second endpoint is a scene clip", () => {
		const sceneClip = templateClip("scene-b");
		const track: VideoTrack = {
			id: "track",
			name: "Main",
			type: "video",
			elements: [
				{
					type: "video",
					id: "video-a",
					name: "Video A",
					mediaId: "asset-a",
					duration: t(100),
					startTime: t(0),
					trimStart: t(0),
					trimEnd: t(0),
					params: {},
				},
				sceneClip,
			],
			transitions: [
				{
					id: "transition",
					type: "transition-fade",
					duration: 40,
					params: {},
					enabled: true,
					elementAId: "video-a",
					elementBId: "scene-b",
				},
			],
			muted: false,
			hidden: false,
		};

		const resolved = resolveTransitionsAtTime({ track, time: t(80) });

		expect(resolved).toHaveLength(1);
		expect(resolved[0]?.elementB).toBe(sceneClip);
	});
});
