import { describe, expect, test } from "bun:test";
import { resolveAnchorMediaId } from "../gauge-data-tab";
import type { GaugeElement, VideoElement } from "@/lib/timeline/types";
import type { EditorCore } from "@/core";

function video(args: {
	id: string;
	mediaId: string;
	startTime: number;
	duration: number;
	hidden?: boolean;
}): VideoElement {
	return {
		id: args.id,
		name: args.id,
		type: "video",
		mediaId: args.mediaId,
		duration: args.duration as never,
		startTime: args.startTime as never,
		trimStart: 0 as never,
		trimEnd: 0 as never,
		params: {},
		hidden: args.hidden,
	};
}

function gauge(args: {
	startTime: number;
	sourceElementId?: string;
	mediaId?: string;
	gaugeId?: string;
}): GaugeElement {
	return {
		id: "g1",
		name: "Gauge",
		type: "gauge",
		gaugeId: args.gaugeId ?? "gauge-speed",
		bindings: { value: "speed" },
		unitSystem: "metric",
		duration: 600_000 as never,
		startTime: args.startTime as never,
		trimStart: 0 as never,
		trimEnd: 0 as never,
		params: {},
		sourceElementId: args.sourceElementId,
		mediaId: args.mediaId,
	};
}

function editorWith(mainVideos: VideoElement[]): EditorCore {
	return {
		scenes: {
			getActiveSceneOrNull: () => ({
				tracks: {
					overlay: [],
					main: {
						id: "main",
						type: "video",
						name: "Main",
						elements: mainVideos,
						hidden: false,
					},
					audio: { id: "a", type: "audio", name: "A", elements: [], volume: 1 },
				},
			}),
		},
	} as unknown as EditorCore;
}

const TPS = 120_000;

describe("resolveAnchorMediaId", () => {
	test("explicit sourceElementId resolves that element's asset", () => {
		const v1 = video({
			id: "v1",
			mediaId: "asset-1",
			startTime: 0,
			duration: 5 * TPS,
		});
		const editor = editorWith([v1]);
		expect(
			resolveAnchorMediaId({
				editor,
				element: gauge({ startTime: 0, sourceElementId: "v1" }),
			}),
		).toBe("asset-1");
	});

	test("no anchor: falls back to the main-track video covering the gauge start", () => {
		const v1 = video({
			id: "v1",
			mediaId: "asset-1",
			startTime: 0,
			duration: 5 * TPS,
		});
		const v2 = video({
			id: "v2",
			mediaId: "asset-2",
			startTime: 6 * TPS,
			duration: 5 * TPS,
		});
		const editor = editorWith([v1, v2]);
		// Gauge starting at 7s is covered by v2 (6..11s).
		expect(
			resolveAnchorMediaId({ editor, element: gauge({ startTime: 7 * TPS }) }),
		).toBe("asset-2");
	});

	test("no anchor and no covering video yields undefined (availability stays empty)", () => {
		const v1 = video({
			id: "v1",
			mediaId: "asset-1",
			startTime: 0,
			duration: 5 * TPS,
		});
		const editor = editorWith([v1]);
		expect(
			resolveAnchorMediaId({
				editor,
				element: gauge({ startTime: 100 * TPS }),
			}),
		).toBeUndefined();
	});

	test("hidden videos never anchor", () => {
		const v1 = video({
			id: "v1",
			mediaId: "asset-1",
			startTime: 0,
			duration: 5 * TPS,
			hidden: true,
		});
		const editor = editorWith([v1]);
		expect(
			resolveAnchorMediaId({ editor, element: gauge({ startTime: 1 * TPS }) }),
		).toBeUndefined();
	});

	test.each([
		"motion-attitude",
		"motion-relative",
		"panorama-globe",
	])("%s requires an explicit source and never falls back on restore", (gaugeId) => {
		const v1 = video({
			id: "v1",
			mediaId: "asset-1",
			startTime: 0,
			duration: 10 * TPS,
		});
		const editor = editorWith([v1]);

		// Explicit source resolves
		expect(
			resolveAnchorMediaId({
				editor,
				element: gauge({
					startTime: 1 * TPS,
					gaugeId,
					sourceElementId: "v1",
				}),
			}),
		).toBe("asset-1");

		// Missing sourceElementId NEVER falls back to covering v1
		expect(
			resolveAnchorMediaId({
				editor,
				element: gauge({
					startTime: 1 * TPS,
					gaugeId,
					sourceElementId: undefined,
				}),
			}),
		).toBeUndefined();

		// Nonexistent sourceElementId NEVER falls back to covering v1
		expect(
			resolveAnchorMediaId({
				editor,
				element: gauge({
					startTime: 1 * TPS,
					gaugeId,
					sourceElementId: "nonexistent",
				}),
			}),
		).toBeUndefined();
	});
});
