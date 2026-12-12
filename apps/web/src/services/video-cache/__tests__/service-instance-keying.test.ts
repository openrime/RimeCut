import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { MediaSource } from "@rimecut/api";
import * as pipelineModule from "../init-pipeline";
import { NativeProducer } from "../native-producer";
import { VideoCache } from "../service";

/**
 * Worker-surface collapse regression: split clips of one media asset placed
 * overlapping on the timeline. The worker attaches an asset-level
 * VideoCacheSource (WorkerMediaSource) and syncs instance entries from render
 * snapshots. Both clip nodes then request frames through the public getFrameAt entrypoint with
 * their own instanceKey — they must land on independent pipelines instead of
 * collapsing onto one FIFO that alternates pullAtTime between two source
 * timelines (the 120fps decode + wrong-frame disorder).
 */

function attachWorkerStyle(cache: InstanceType<typeof VideoCache>) {
	const file = new File([], "hero8.mp4", { type: "video/mp4" });
	const source: MediaSource = { kind: "file", file };
	// Mirrors WorkerMediaSource.getTimelineVideos: bare asset entry before any
	// render snapshot synced instances, instance entries after.
	let instances: Array<{ mediaId: string; instanceKey: string }> = [];
	const listeners = new Set<() => void>();
	cache.attach({
		getTimelineVideos: () =>
			instances.length > 0
				? instances.map((entry) => ({
						mediaId: entry.mediaId,
						source,
						instanceKey: entry.instanceKey,
					}))
				: [{ mediaId: "hero8", source }],
		subscribe: (cb: () => void) => {
			listeners.add(cb);
			return () => {
				listeners.delete(cb);
			};
		},
	});
	return {
		source,
		setInstancesWithoutNotify: (
			entries: Array<{ mediaId: string; instanceKey: string }>,
		) => {
			instances = entries;
		},
		syncInstances: (
			entries: Array<{ mediaId: string; instanceKey: string }>,
		) => {
			instances = entries;
			// WorkerMediaSource.notify() → VideoCache reconcile picks up the
			// instance-scoped timeline keys.
			for (const listener of listeners) listener();
		},
	};
}

describe("VideoCache worker-surface instance keying", () => {
	let restorePipeline: () => void;
	beforeEach(() => {
		const stub = spyOn(pipelineModule, "initPipeline").mockImplementation(
			async () => ({
				// These tests only need independent producer instances and never open media.
				producer: new NativeProducer({ mediaId: "hero8", path: "hero8.mp4" }),
				frameRate: 60,
				frameCount: 360,
				isDualTrack: false,
				rotation: 0,
			}),
		);
		restorePipeline = () => stub.mockRestore();
	});
	afterEach(() => restorePipeline());

	test("overlapping split clips get independent pipelines after instance sync", async () => {
		const cache = new VideoCache();
		const harness = attachWorkerStyle(cache);

		// Render snapshot synced: left clip + overlapping right clip.
		harness.syncInstances([
			{ mediaId: "hero8", instanceKey: "clip-left" },
			{ mediaId: "hero8", instanceKey: "clip-right" },
		]);

		// Paused overlap render: both nodes request their frames.
		await cache.getFrameAt({
			mediaId: "hero8",
			source: harness.source,
			time: 2.4,
			instanceKey: "clip-left",
		});
		await cache.getFrameAt({
			mediaId: "hero8",
			source: harness.source,
			time: 3.4,
			instanceKey: "clip-right",
		});

		const stats = cache.getStats();
		expect(Object.keys(stats.pipelines).sort()).toEqual([
			"hero8::clip-left",
			"hero8::clip-right",
		]);
	});

	test("before instance sync, instance requests fall back to one bare pipeline", async () => {
		const cache = new VideoCache();
		const harness = attachWorkerStyle(cache);

		// First access happens before any render synced instances: both clip
		// requests exercise the cache's bare-asset compatibility fallback.
		await cache.getFrameAt({
			mediaId: "hero8",
			source: harness.source,
			time: 2.4,
			instanceKey: "clip-left",
		});
		await cache.getFrameAt({
			mediaId: "hero8",
			source: harness.source,
			time: 3.4,
			instanceKey: "clip-right",
		});

		const stats = cache.getStats();
		expect(Object.keys(stats.pipelines)).toEqual(["hero8"]);
	});

	test("refreshes timeline membership before an exact cover frame after split", async () => {
		const cache = new VideoCache();
		const harness = attachWorkerStyle(cache);
		harness.setInstancesWithoutNotify([
			{ mediaId: "hero8", instanceKey: "clip-left" },
		]);
		await cache.getExactFrameAt({
			mediaId: "hero8",
			source: harness.source,
			time: 1,
			instanceKey: "clip-left",
		});

		harness.setInstancesWithoutNotify([
			{ mediaId: "hero8", instanceKey: "clip-left" },
			{ mediaId: "hero8", instanceKey: "clip-right" },
		]);
		await cache.getExactFrameAt({
			mediaId: "hero8",
			source: harness.source,
			time: 3,
			instanceKey: "clip-right",
		});

		expect(Object.keys(cache.getStats().pipelines)).toContain(
			"hero8::clip-right",
		);
	});

	test("warmUp with instanceKey prewarms that clip's pipeline", async () => {
		const cache = new VideoCache();
		const harness = attachWorkerStyle(cache);
		harness.syncInstances([
			{ mediaId: "hero8", instanceKey: "clip-left" },
			{ mediaId: "hero8", instanceKey: "clip-right" },
		]);

		const warmed = await cache.warmUp({
			mediaId: "hero8",
			source: harness.source,
			time: 3,
			instanceKey: "clip-right",
		});

		expect(warmed).toBe(true);
		const stats = cache.getStats();
		expect(Object.keys(stats.pipelines)).toEqual(["hero8::clip-right"]);
	});
});
