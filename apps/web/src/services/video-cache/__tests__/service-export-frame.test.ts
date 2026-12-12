import { describe, expect, test } from "bun:test";
import type { MediaSource } from "@rimecut/api";

import { VideoCache } from "../service";

describe("VideoCache async frame access", () => {
	test("getFrameAt delegates to exact sampling instead of preview stale-frame access", async () => {
		const cache = new VideoCache();
		const file = new File([], "dual-track.mp4", { type: "video/mp4" });
		const source = { kind: "file" as const, file };
		cache.attach({
			getTimelineVideos: () => [{ mediaId: "asset-1", source }],
			subscribe: () => () => {},
		});

		const calls: Array<{
			mediaId: string;
			source: MediaSource;
			time: number;
			videoTrack?: 0 | 1;
		}> = [];
		cache.getExactFrameAt = async (request) => {
			calls.push(request);
			return null;
		};

		await cache.getFrameAt({ mediaId: "asset-1", source, time: 1.25 });

		expect(calls).toEqual([{ mediaId: "asset-1", source, time: 1.25 }]);
	});

	test("getFrameAt forwards the clip instance key to exact sampling", async () => {
		const cache = new VideoCache();
		const file = new File([], "split-clip.mp4", { type: "video/mp4" });
		const source = { kind: "file" as const, file };
		cache.attach({
			getTimelineVideos: () => [
				{ mediaId: "asset-1", source, instanceKey: "clip-left" },
				{ mediaId: "asset-1", source, instanceKey: "clip-right" },
			],
			subscribe: () => () => {},
		});
		const calls: string[] = [];
		cache.getExactFrameAt = async (request) => {
			calls.push(request.instanceKey ?? "default");
			return null;
		};

		await cache.getFrameAt({
			mediaId: "asset-1",
			source,
			time: 1.25,
			instanceKey: "clip-left",
		});
		await cache.getFrameAt({
			mediaId: "asset-1",
			source,
			time: 1.25,
			instanceKey: "clip-right",
		});

		expect(calls).toEqual(["clip-left", "clip-right"]);
	});

	test("explicit seek uses exact sampling while playback is active", async () => {
		const cache = new VideoCache();
		const file = new File([], "seek.mp4", { type: "video/mp4" });
		const source = { kind: "file" as const, file };
		cache.attach({
			getTimelineVideos: () => [{ mediaId: "asset-1", source }],
			subscribe: () => () => {},
		});
		const calls: string[] = [];
		cache.getExactFrameAt = async () => {
			calls.push("exact");
			return null;
		};
		cache.setPlaybackActive(true);
		cache.setExplicitSeek(true);

		await cache.getFrameAt({ mediaId: "asset-1", source, time: 20 });

		expect(calls).toEqual(["exact"]);
	});

	test("does not treat a transient exact sample miss as a permanent cover failure", async () => {
		const cache = new VideoCache();
		const file = new File([], "cover.mp4", { type: "video/mp4" });
		const source = { kind: "file" as const, file };
		cache.attach({
			getTimelineVideos: () => [{ mediaId: "cover", source }],
			subscribe: () => () => {},
		});
		let samples = 0;
		const frame = {
			kind: "video-frame" as const,
			source: {} as VideoFrame,
			width: 16,
			height: 16,
			timestamp: 1,
			duration: 1,
		};
		cache.getExactFrameAt = async () => {
			samples++;
			return samples === 1 ? null : frame;
		};
		await expect(
			cache.getFrameAt({ mediaId: "cover", source, time: 1 }),
		).resolves.toBeNull();
		await expect(
			cache.getFrameAt({ mediaId: "cover", source, time: 1 }),
		).resolves.toBe(frame);
	});
});
