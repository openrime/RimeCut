import { expect, test } from "bun:test";
import type { EditorCore } from "@/core";
import type { MediaAsset } from "@/lib/media/types";
import {
	appendTrackingHistory,
	removeTrackingHistory,
	snapshotTrackingHistory,
} from "@/lib/tracking/tracking-history";
import { videoElement, videoTrack } from "@/test-utils/factories";
import { createToolContext, type ToolContext } from "../tool-context";
import { createTrackingTools } from "../tracking-tools";

function buildTrackingToolContext(options: {
	element: ReturnType<typeof videoElement>;
	assets: MediaAsset[];
	upsertKeyframes: (input: {
		keyframes: Array<{ propertyPath: string }>;
	}) => Promise<void>;
}): ToolContext {
	const track = videoTrack({ id: "track", elements: [options.element] });
	const editor = Object.create(null) as EditorCore;
	Object.assign(editor, {
		media: { getAssets: () => options.assets },
		timeline: { upsertKeyframes: options.upsertKeyframes },
	});
	return {
		...createToolContext(() => editor),
		resolve: {
			element: () => ({ element: options.element, track }),
			track: () => track,
			findTrackForElement: () => track,
		},
	};
}

test("bake_tracking waits for the captured timeline commit and propagates rejection", async () => {
	const element = videoElement({
		id: "clip",
		mediaId: "asset",
		params: { "tracking.markersList": '[{"id":"marker"}]' },
	});
	appendTrackingHistory("clip", "marker", {
		frame: 1,
		time: 1,
		points: [{ x: 0.5, y: 0.25, status: 0, error: 0 }],
	});
	let finish!: () => void;
	let reject!: (error: Error) => void;
	let fail = false;
	const gate = new Promise<void>((resolve, rejectPromise) => {
		finish = resolve;
		reject = rejectPromise;
	});
	const ctx = buildTrackingToolContext({
		element,
		assets: [],
		upsertKeyframes: async () => {
			if (fail) await gate;
		},
	});
	const tool = createTrackingTools(ctx).find(
		(entry) => entry.name === "bake_tracking",
	);
	if (!tool) throw new Error("bake_tracking is missing");
	fail = true;
	let settled = false;
	const pending = tool
		.execute({ elementId: "clip", applyMode: "position" })
		.then((result) => {
			settled = true;
			return result;
		});
	await Promise.resolve();
	expect(settled).toBe(false);
	reject(new Error("Session write rejected"));
	await expect(pending).resolves.toMatchObject({
		success: false,
		message: "Session write rejected",
	});
	expect(snapshotTrackingHistory("clip", ["marker"]).marker).toHaveLength(1);
	removeTrackingHistory("clip", "marker");
	finish();
});

test("bake_tracking converts 360-degree panoramic tracking into panorama pan and tilt keyframes", async () => {
	const element = videoElement({
		id: "pano-clip",
		mediaId: "pano-asset",
		params: { "tracking.markersList": '[{"id":"pano-marker"}]' },
	});
	appendTrackingHistory("pano-clip", "pano-marker", {
		frame: 1,
		time: 120_000,
		points: [{ x: 0.75, y: 0.5, status: 0, error: 0 }],
	});
	const writtenPaths: string[] = [];
	const panoramicAsset: MediaAsset = {
		id: "pano-asset",
		name: "panorama-360.mp4",
		type: "video",
		source: { kind: "native-path", path: "C:/media/panorama-360.mp4" },
		width: 3840,
		height: 1920,
		duration: 5,
		panoramic: {
			isPanoramic: true,
			sourceFormat: "equirectangular",
			hfov: 360,
			vfov: 180,
		},
	};
	const ctx = buildTrackingToolContext({
		element,
		assets: [panoramicAsset],
		upsertKeyframes: async ({ keyframes }) => {
			for (const kf of keyframes) writtenPaths.push(kf.propertyPath);
		},
	});
	const tool = createTrackingTools(ctx).find(
		(entry) => entry.name === "bake_tracking",
	);
	if (!tool) throw new Error("bake_tracking is missing");
	try {
		const result = await tool.execute({
			elementId: "pano-clip",
			applyMode: "position",
		});
		expect(result.success).toBe(true);
		expect(writtenPaths).toContain("panorama.pan");
		expect(writtenPaths).toContain("panorama.tilt");
		expect(writtenPaths).not.toContain("tracking.result.x");
		expect(writtenPaths).not.toContain("tracking.result.y");
	} finally {
		removeTrackingHistory("pano-clip", "pano-marker");
	}
});
