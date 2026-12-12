import { describe, expect, test } from "bun:test";
import type { TScene, VideoElement } from "@/lib/timeline/types";
import {
	ZERO,
	mt,
	sceneWithTracks,
	videoElement,
} from "@/test-utils/factories";
import {
	collectSceneVideoInstances,
	getSceneVideoInstanceKey,
} from "../scene-video-instances";

const templateClip = (
	id: string,
	templateScene: TScene,
	mediaOverrides: Record<string, string>,
): VideoElement =>
	({
		id,
		type: "template-clip",
		name: "Template",
		startTime: ZERO,
		duration: mt(4),
		trimStart: ZERO,
		trimEnd: ZERO,
		params: {},
		templateScene,
		textOverrides: {},
		mediaOverrides,
		mediaTrimStartOverrides: {},
	}) as unknown as VideoElement;

describe("collectSceneVideoInstances", () => {
	test("keys overlapping clips by qualified occurrence, not element id", () => {
		const scene = sceneWithTracks({
			mainElements: [
				videoElement({ id: "clip-left", mediaId: "hero8" }),
				videoElement({ id: "clip-right", mediaId: "hero8", trimStart: mt(3) }),
			],
		});

		expect(collectSceneVideoInstances(scene)).toEqual([
			{
				mediaId: "hero8",
				instanceKey: "track-main/clip-left",
				parentOccurrenceId: "",
				trackId: "track-main",
				elementId: "clip-left",
			},
			{
				mediaId: "hero8",
				instanceKey: "track-main/clip-right",
				parentOccurrenceId: "",
				trackId: "track-main",
				elementId: "clip-right",
			},
		]);
	});

	test("resolves template sub-elements through the Rust override traversal", () => {
		const scene = sceneWithTracks({
			mainElements: [
				templateClip(
					"tpl-1",
					sceneWithTracks({
						mainElements: [videoElement({ id: "sub-a", mediaId: "sub-orig" })],
					}),
					{ "sub-a": "sub-overridden", __main_media__: "tpl-main" },
				),
			],
		});

		expect(collectSceneVideoInstances(scene)).toEqual([
			{
				mediaId: "sub-overridden",
				instanceKey: "track-main/tpl-1/track-main/sub-a",
				parentOccurrenceId: "track-main/tpl-1",
				trackId: "track-main",
				elementId: "sub-a",
			},
		]);
		expect(
			getSceneVideoInstanceKey(scene, "track-main", "sub-a"),
		).toBeUndefined();
	});

	test("injects __main_media__ only when the template main track has no visual source", () => {
		const scene = sceneWithTracks({
			mainElements: [
				templateClip("tpl-1", sceneWithTracks({ mainElements: [] }), {
					__main_media__: "tpl-main",
				}),
			],
		});

		expect(collectSceneVideoInstances(scene)).toEqual([
			{
				mediaId: "tpl-main",
				instanceKey: "track-main/tpl-1/track-main/__main_media__",
				parentOccurrenceId: "track-main/tpl-1",
				trackId: "track-main",
				elementId: "__main_media__",
			},
		]);
	});
});

describe("getSceneVideoInstanceKey", () => {
	test("resolves root decoder keys from raw element ids and caches the inventory", () => {
		const scene = sceneWithTracks({
			mainElements: [
				videoElement({ id: "clip-left", mediaId: "hero8" }),
				videoElement({ id: "clip-right", mediaId: "hero8" }),
			],
		});

		expect(collectSceneVideoInstances(scene)).toBe(
			collectSceneVideoInstances(scene),
		);
		expect(getSceneVideoInstanceKey(scene, "track-main", "clip-right")).toBe(
			"track-main/clip-right",
		);
		expect(
			getSceneVideoInstanceKey(scene, "other-track", "clip-right"),
		).toBeUndefined();
		expect(
			getSceneVideoInstanceKey(scene, "track-main", "missing"),
		).toBeUndefined();
	});
});
