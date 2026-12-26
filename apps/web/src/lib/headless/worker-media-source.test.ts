import { expect, test } from "bun:test";
import type { MediaAsset } from "@/lib/media/types";
import { WorkerMediaSource } from "./worker-media-source";

function video(id: string): MediaAsset {
	return {
		id,
		type: "video",
		source: { kind: "file", file: new File([], `${id}.mp4`) },
	} as MediaAsset;
}

test("Worker media source notifies cache when media opens and closes", () => {
	const source = new WorkerMediaSource();
	let calls = 0;
	source.subscribe(() => calls++);

	source.set(video("one"));
	expect(source.getTimelineVideos().map((item) => item.mediaId)).toEqual([
		"one",
	]);
	source.delete("one");
	expect(source.getTimelineVideos()).toEqual([]);
	expect(calls).toBe(2);
});

test("instance sync keeps overlapping split clips on independent pipelines", () => {
	const source = new WorkerMediaSource();
	let calls = 0;
	source.subscribe(() => calls++);

	source.set(video("hero8"));
	// Same shape a render snapshot yields for two split clips of one asset:
	// left [0,3) src 0, right [2,5) src 3 — overlapping.
	source.syncTimelineInstances([
		{ mediaId: "hero8", instanceKey: "clip-left" },
		{ mediaId: "hero8", instanceKey: "clip-right" },
	]);

	const videos = source.getTimelineVideos();
	expect(videos).toEqual([
		{ mediaId: "hero8", source: videos[0].source, instanceKey: "clip-left" },
		{ mediaId: "hero8", source: videos[0].source, instanceKey: "clip-right" },
	]);
	// No bare asset-level entry remains — both instances own explicit keys.
	expect(videos.some((item) => item.instanceKey === undefined)).toBe(false);

	// Deleting the asset drops its instances too.
	source.delete("hero8");
	expect(source.getTimelineVideos()).toEqual([]);
	expect(calls).toBe(3);
});

test("instance entries for unopened assets are ignored until openMedia", () => {
	const source = new WorkerMediaSource();
	source.syncTimelineInstances([
		{ mediaId: "not-open", instanceKey: "clip-a" },
	]);
	expect(source.getTimelineVideos()).toEqual([]);

	source.set(video("not-open"));
	// A later sync picks the entry up once the asset exists.
	source.syncTimelineInstances([
		{ mediaId: "not-open", instanceKey: "clip-a" },
	]);
	expect(source.getTimelineVideos().map((item) => item.instanceKey)).toEqual([
		"clip-a",
	]);
});

test("retainTimelineInstances unions export occurrences without evicting active preview or falling back to bare assets on empty scenes", () => {
	const source = new WorkerMediaSource();
	source.set(video("preview-asset"));
	source.set(video("export-asset"));
	source.syncTimelineInstances([
		{ mediaId: "preview-asset", instanceKey: "main/preview-clip" },
	]);

	const releaseVideoExport = source.retainTimelineInstances("export:sub-1", [
		{ mediaId: "export-asset", instanceKey: "sub/clip-left" },
		{ mediaId: "export-asset", instanceKey: "sub/clip-right" },
	]);
	expect(
		source
			.getTimelineVideos()
			.map((item) => `${item.mediaId}::${item.instanceKey ?? ""}`),
	).toEqual([
		"preview-asset::main/preview-clip",
		"export-asset::sub/clip-left",
		"export-asset::sub/clip-right",
	]);

	const releaseEmptyExport = source.retainTimelineInstances("export:empty", []);
	expect(
		source
			.getTimelineVideos()
			.map((item) => `${item.mediaId}::${item.instanceKey ?? ""}`),
	).toContain("preview-asset::main/preview-clip");

	releaseEmptyExport();
	releaseVideoExport();
	expect(
		source
			.getTimelineVideos()
			.map((item) => `${item.mediaId}::${item.instanceKey ?? ""}`),
	).toEqual(["preview-asset::main/preview-clip"]);
});
