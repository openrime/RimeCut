import { describe, expect, test } from "bun:test";
import type { MediaAsset } from "@/lib/media/types";
import {
	MediaAssetBackgroundTaskController,
	registerMediaAssetBackgroundTask,
} from "../background-processing";

function asset(id: string): MediaAsset {
	return {
		id,
		name: id,
		type: "video",
		size: 1,
		lastModified: 0,
		source: { kind: "file", file: new File([id], `${id}.mp4`) },
	} satisfies MediaAsset;
}

function deferred<T>() {
	return Promise.withResolvers<T>();
}

describe("MediaAssetBackgroundTaskController", () => {
	test("samples a panorama poster after the telemetry patch is persisted", async () => {
		const source = asset("panorama");
		const persistTelemetry = deferred<void>();
		const telemetryStarted = deferred<void>();
		const poster = deferred<MediaAsset>();
		registerMediaAssetBackgroundTask({
			asset: source,
			task: {
				stages: [
					{
						id: "poster",
						afterTelemetry: true,
						async run({ asset }) {
							poster.resolve(asset);
							return { thumbnailUrl: "stabilized" };
						},
					},
					{
						id: "telemetry",
						async run() {
							return { telemetryStatus: "ready", gyro: { hasImu: true } };
						},
					},
				],
			},
		});
		const controller = new MediaAssetBackgroundTaskController();
		const commits: string[] = [];
		const done = controller.start({
			sourceAsset: source,
			targetAssetId: "target",
			async applyPatch({ stageId }) {
				if (stageId === "telemetry") {
					telemetryStarted.resolve();
					await persistTelemetry.promise;
				}
				commits.push(stageId);
			},
		});
		await telemetryStarted.promise;
		expect(commits).toEqual([]);
		persistTelemetry.resolve();
		expect(await poster.promise).toMatchObject({
			telemetryStatus: "ready",
			gyro: { hasImu: true },
		});
		await done;
		expect(commits).toEqual(["telemetry", "poster"]);
	});

	test("runs stages in parallel and commits patches serially without changing identity", async () => {
		const source = asset("source");
		const first = deferred<{ thumbnailUrl: string }>();
		const second = deferred<{ width: number }>();
		let running = 0;
		let maxRunning = 0;
		const commits: Array<{
			id?: string;
			source?: unknown;
			width?: number;
			thumbnailUrl?: string;
		}> = [];
		registerMediaAssetBackgroundTask({
			asset: source,
			task: {
				stages: [
					{
						id: "thumbnail",
						async run() {
							running += 1;
							maxRunning = Math.max(maxRunning, running);
							const result = await first.promise;
							running -= 1;
							return result;
						},
					},
					{
						id: "metadata",
						async run() {
							running += 1;
							maxRunning = Math.max(maxRunning, running);
							const result = await second.promise;
							running -= 1;
							return result;
						},
					},
				],
			},
		});
		const controller = new MediaAssetBackgroundTaskController();
		const done = controller.start({
			sourceAsset: source,
			targetAssetId: "target",
			applyPatch: async ({ patch }) => {
				commits.push(patch);
			},
		});
		expect(done).not.toBeNull();
		await Promise.resolve();
		second.resolve({ width: 1920 });
		first.resolve({ thumbnailUrl: "thumb" });
		await done;
		expect(maxRunning).toBe(2);
		expect(commits).toEqual([{ width: 1920 }, { thumbnailUrl: "thumb" }]);
		expect(
			commits.every((patch) => !("id" in patch) && !("source" in patch)),
		).toBe(true);
	});

	test("cancellation rejects late stages and does not commit", async () => {
		const source = asset("cancel");
		const late = deferred<{ width: number }>();
		let commits = 0;
		registerMediaAssetBackgroundTask({
			asset: source,
			task: { stages: [{ id: "metadata", run: async () => late.promise }] },
		});
		const controller = new MediaAssetBackgroundTaskController();
		const done = controller.start({
			sourceAsset: source,
			targetAssetId: "target",
			applyPatch: async () => {
				commits += 1;
			},
		});
		controller.cancel({ targetAssetId: "target" });
		late.resolve({ width: 1 });
		await done;
		expect(commits).toBe(0);
	});

	test("removal reconciliation aborts the task and rejects a late patch", async () => {
		const source = asset("removed");
		const late = deferred<{ width: number }>();
		let commits = 0;
		registerMediaAssetBackgroundTask({
			asset: source,
			task: {
				stages: [{ id: "metadata", run: async () => late.promise }],
			},
		});
		const controller = new MediaAssetBackgroundTaskController();
		const done = controller.start({
			sourceAsset: source,
			targetAssetId: "target",
			applyPatch: async () => {
				commits += 1;
			},
		});
		controller.reconcile({ activeAssetIds: new Set() });
		late.resolve({ width: 1920 });
		await done;
		expect(commits).toBe(0);
		expect(controller.hasActiveTask({ targetAssetId: "target" })).toBe(false);
	});

	test("sanitizes source identity fields from background patches", async () => {
		const source = asset("identity");
		const replacementSource = {
			kind: "file",
			file: new File(["replacement"], "replacement.mp4"),
		} as const;
		const committed: Record<string, unknown>[] = [];
		registerMediaAssetBackgroundTask({
			asset: source,
			task: {
				stages: [
					{
						id: "malicious",
						run: async () =>
							({
								id: "replacement",
								source: replacementSource,
								url: "blob:replacement",
								width: 1920,
							}) as never,
					},
				],
			},
		});
		const controller = new MediaAssetBackgroundTaskController();
		await controller.start({
			sourceAsset: source,
			targetAssetId: "target",
			applyPatch: async ({ patch }) => {
				committed.push(patch);
			},
		});
		expect(committed).toEqual([{ width: 1920 }]);
	});
});
