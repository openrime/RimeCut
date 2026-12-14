import { describe, expect, test } from "bun:test";
import type { EditorCore } from "@/core";
import { TemplateManager } from "../template-manager";
import type { TemplateDefinition } from "@/lib/templates/types";
import {
	mediaTimeFromSeconds,
	TICKS_PER_SECOND,
	ZERO_MEDIA_TIME,
} from "@/lib/wasm";

function editorStub(): EditorCore {
	return {} as unknown as EditorCore;
}

// A 4-second template: TemplateDefinition.duration is MediaTime ticks
// (stamped by computeSceneDuration, rendered by formatDuration as
// ticks/120000). The branded literal keeps assertions type-safe.
const FOUR_SECONDS = mediaTimeFromSeconds({ seconds: 4 });

function templateWithDuration(
	ticks: number,
	aspectRatio: TemplateDefinition["aspectRatio"] = "16:9",
): TemplateDefinition {
	return {
		id: `tpl-${ticks}`,
		version: 1,
		name: "Duration Test",
		description: "",
		thumbnail: "",
		tags: [],
		category: "intro",
		level: "template",
		duration: ticks,
		aspectRatio,
		params: [],
		scene: {
			id: "tpl-scene",
			name: "Duration Test",
			isMain: false,
			bookmarks: [],
			tracks: {
				main: {
					id: "track-main",
					name: "Main",
					type: "video",
					elements: [],
					muted: false,
					hidden: false,
				},
				overlay: [],
				audio: [],
			},
		} as never,
		assets: [],
		source: "builtin",
		createdAt: "2026-01-01T00:00:00.000Z",
	};
}

describe("TemplateManager duration units", () => {
	// Instantiation must pass ticks through verbatim; routing them through
	// mediaTimeFromSeconds once produced a 57.6-billion-tick (~5.5-day) clip
	// that froze the timeline.
	test("insertTemplateClip uses template duration ticks verbatim", () => {
		const manager = new TemplateManager(editorStub());
		manager.store.register(templateWithDuration(FOUR_SECONDS));

		const clip = manager.insertTemplateClip(
			`tpl-${FOUR_SECONDS}`,
			"track-main",
			ZERO_MEDIA_TIME,
		);

		expect(clip).not.toBeNull();
		expect(clip?.duration).toBe(FOUR_SECONDS);
	});

	test("createProjectFromTemplate stamps project duration in ticks", () => {
		const manager = new TemplateManager(editorStub());
		manager.store.register(templateWithDuration(FOUR_SECONDS));

		const project = manager.createProjectFromTemplate(`tpl-${FOUR_SECONDS}`);

		expect(project).not.toBeNull();
		expect(project?.metadata.duration).toBe(FOUR_SECONDS);
	});

	test("createProjectFromTemplate uses the 3:4 canvas dimensions", () => {
		const manager = new TemplateManager(editorStub());
		manager.store.register(templateWithDuration(FOUR_SECONDS, "3:4"));

		const project = manager.createProjectFromTemplate(`tpl-${FOUR_SECONDS}`);

		expect(project?.settings.canvasSize).toEqual({ width: 1080, height: 1440 });
	});

	test("four-second template is 480000 ticks at the repo time base", () => {
		expect(Number(FOUR_SECONDS)).toBe(4 * TICKS_PER_SECOND);
	});
});
