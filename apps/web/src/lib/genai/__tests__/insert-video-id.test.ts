import { describe, expect, it } from "bun:test";
import type { EditorCore } from "@/core";
import {
	genaiVideoMediaAssetId,
	insertGenaiVideoIntoTimeline,
} from "../insert-video";

it("warms the committed occurrence at the playhead's nonzero media time", async () => {
	const requests: unknown[] = [];
	const asset = {
		id: "genai-video-seedance-task",
		name: "generated.mp4",
		duration: 10,
		source: { kind: "file", file: new File([], "generated.mp4") },
	};
	const inserted = { id: "committed-video", type: "video", mediaId: asset.id };
	const scene = {
		tracks: { main: { id: "main", elements: [inserted] }, overlay: [] },
	};
	let invalidations = 0;
	const editor = {
		project: { getActive: () => ({ metadata: { id: "project" } }) },
		media: { getAssets: () => [asset] },
		playback: {
			getCurrentTime: () => 960_000,
			warmVideoFrame: async (request: unknown) => {
				requests.push(request);
				return true;
			},
		},
		timeline: { insertElement: async () => {} },
		scenes: { getActiveScene: () => scene },
		selection: {
			getSnapshot: () => ({
				selectedElements: [{ trackId: "main", elementId: inserted.id }],
			}),
		},
		renderer: {
			invalidate: () => {
				invalidations++;
			},
		},
	} as unknown as EditorCore;
	await insertGenaiVideoIntoTimeline({
		editor,
		provider: "seedance",
		taskId: "task",
		videoUrl: "unused",
		prompt: "generated video",
		model: "model",
		aspectRatio: "16:9",
		resolution: "720p",
		durationSeconds: 10,
		startTimeSeconds: 5,
	});
	expect(requests).toEqual([
		{
			mediaId: asset.id,
			source: asset.source,
			time: 3,
			instanceKey: "main/committed-video",
		},
	]);
	expect(invalidations).toBe(1);
});

describe("generated video asset identity", () => {
	it("qualifies stable task ids by provider", () => {
		expect(
			genaiVideoMediaAssetId({ provider: "seedance", taskId: "same" }),
		).toBe("genai-video-seedance-same");
		expect(
			genaiVideoMediaAssetId({ provider: "minimax-h3", taskId: "same" }),
		).toBe("genai-video-minimax-h3-same");
	});
});
