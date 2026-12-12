import { describe, expect, test } from "bun:test";
import { remapTemplateMediaIds } from "@/lib/templates/remap-media-ids";
import type { TScene } from "@/lib/timeline/types";

function elementWith(mediaId: string): Record<string, unknown> {
	return { id: `el-${mediaId}`, type: "video", mediaId, name: mediaId };
}

function audioElementWith(mediaId: string): Record<string, unknown> {
	return {
		id: `aud-${mediaId}`,
		type: "audio",
		sourceType: "upload",
		mediaId,
		name: mediaId,
	};
}

function makeScene(): TScene {
	return {
		id: "scene-1",
		name: "Scene",
		isMain: true,
		bookmarks: [],
		tracks: {
			main: {
				id: "track-main",
				type: "video",
				elements: [elementWith("m-video") as never],
			},
			overlay: [
				{
					id: "track-overlay",
					type: "video",
					elements: [elementWith("m-image") as never],
				},
			],
			audio: [
				{
					id: "track-audio",
					type: "audio",
					elements: [audioElementWith("m-audio") as never],
				},
			],
		},
	} as unknown as TScene;
}

describe("remapTemplateMediaIds", () => {
	test("remaps mediaIds across main, overlay and audio tracks", () => {
		const scene = makeScene();
		remapTemplateMediaIds(scene, new Map([["m-video", "v2"]]));
		remapTemplateMediaIds(scene, new Map([["m-image", "i2"]]));
		remapTemplateMediaIds(scene, new Map([["m-audio", "a2"]]));

		expect((scene.tracks.main.elements[0] as { mediaId: string }).mediaId).toBe(
			"v2",
		);
		expect(
			(scene.tracks.overlay[0].elements[0] as { mediaId: string }).mediaId,
		).toBe("i2");
		expect(
			(scene.tracks.audio[0].elements[0] as { mediaId: string }).mediaId,
		).toBe("a2");
	});

	test("recurses into template-clip nested scenes", () => {
		const scene = makeScene();
		const nested = makeScene();
		scene.tracks.main.elements.push({
			id: "tc1",
			type: "template-clip",
			templateScene: nested,
		} as never);

		remapTemplateMediaIds(scene, new Map([["m-video", "v-nested"]]));
		expect(
			(nested.tracks.main.elements[0] as { mediaId: string }).mediaId,
		).toBe("v-nested");
	});

	test("leaves unmapped mediaIds untouched", () => {
		const scene = makeScene();
		remapTemplateMediaIds(scene, new Map([["other", "x"]]));
		expect((scene.tracks.main.elements[0] as { mediaId: string }).mediaId).toBe(
			"m-video",
		);
	});
});
