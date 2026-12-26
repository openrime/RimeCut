import { afterEach, expect, test } from "bun:test";
import type { EditorCore } from "@/core";
import { ZERO_MEDIA_TIME } from "@/lib/wasm";
import { videoCache } from "@/services/video-cache/service";
import { PlaybackManager } from "./playback-manager";

const warmUps: Array<{
	mediaId: string;
	time?: number;
	instanceKey?: string;
}> = [];
const originalRequestAnimationFrame = globalThis.requestAnimationFrame;
const originalCancelAnimationFrame = globalThis.cancelAnimationFrame;
const originalWarmUp = videoCache.warmUp.bind(videoCache);

afterEach(() => {
	warmUps.length = 0;
	globalThis.requestAnimationFrame = originalRequestAnimationFrame;
	globalThis.cancelAnimationFrame = originalCancelAnimationFrame;
	videoCache.warmUp = originalWarmUp;
});

/**
 * Let the manager's fire-and-forget prewarm work settle. `play()` calls
 * `void prewarmCurrentVideoClip()` and `void prewarmAdjacentVideoClip()`,
 * which await across several microtask turns before `prewarmInFlight` clears.
 * A single `await Promise.resolve()` only advances one link, so the next
 * `play()` would see the guard still set, silently drop its adjacent prewarm,
 * and the assertion would observe a stale warm-up sequence.
 *
 * A macrotask boundary is only reached once the entire microtask queue has
 * drained, so this waits on the real lifecycle without depending on the
 * chain's internal depth — no sleeps, timers-as-delay or polling.
 */
function awaitPrewarmSettled(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

test("seeking back and replaying re-warms the same adjacent clip", async () => {
	videoCache.warmUp = async (request) => {
		warmUps.push({
			mediaId: request.mediaId,
			time: request.time,
			instanceKey: request.instanceKey,
		});
		return true;
	};
	globalThis.requestAnimationFrame = (() => 1) as typeof requestAnimationFrame;
	globalThis.cancelAnimationFrame = (() =>
		undefined) as typeof cancelAnimationFrame;
	const normal = {
		id: "normal-element",
		mediaId: "normal-media",
		type: "video",
		startTime: 0,
		duration: 240_000,
		trimStart: 0,
	};
	const panorama = {
		id: "panorama-element",
		mediaId: "panorama-media",
		type: "video",
		startTime: 240_000,
		duration: 240_000,
		trimStart: 120_000,
	};
	const scene = {
		tracks: {
			main: { id: "main", elements: [normal, panorama], transitions: [] },
			overlay: [],
		},
	};
	const editor = {
		timeline: {
			getTotalDuration: () => 480_000,
			subscribe: () => () => undefined,
		},
		scenes: {
			getActiveScene: () => scene,
			getActiveSceneOrNull: () => scene,
			subscribe: () => () => undefined,
		},
		project: {
			getActive: () => ({
				settings: { fps: { numerator: 30, denominator: 1 } },
			}),
		},
		media: {
			getAssets: () => [
				{ id: "normal-media", source: { kind: "file" } },
				{ id: "panorama-media", source: { kind: "file" } },
			],
		},
		getHeadlessSession: () => null,
	} as unknown as EditorCore;
	const manager = new PlaybackManager(editor);

	manager.play();
	await awaitPrewarmSettled();
	expect(warmUps).toEqual([
		{
			mediaId: "normal-media",
			time: 0,
			instanceKey: "main/normal-element",
		},
		{
			mediaId: "panorama-media",
			time: 1,
			instanceKey: "main/panorama-element",
		},
	]);
	manager.pause();

	manager.seek({ time: ZERO_MEDIA_TIME });
	manager.play();
	await awaitPrewarmSettled();

	expect(warmUps).toEqual([
		{
			mediaId: "normal-media",
			time: 0,
			instanceKey: "main/normal-element",
		},
		{
			mediaId: "panorama-media",
			time: 1,
			instanceKey: "main/panorama-element",
		},
		{
			mediaId: "normal-media",
			time: 0,
			instanceKey: "main/normal-element",
		},
		{
			mediaId: "panorama-media",
			time: 1,
			instanceKey: "main/panorama-element",
		},
	]);
	manager.pause();
});

test("prewarms an overlapping split clip from the same media asset", async () => {
	videoCache.warmUp = async (request) => {
		warmUps.push({
			mediaId: request.mediaId,
			time: request.time,
			instanceKey: request.instanceKey,
		});
		return true;
	};
	globalThis.requestAnimationFrame = (() => 1) as typeof requestAnimationFrame;
	globalThis.cancelAnimationFrame = (() =>
		undefined) as typeof cancelAnimationFrame;
	const scene = {
		tracks: {
			main: {
				id: "main",
				elements: [
					{
						id: "clip-left",
						mediaId: "hero8",
						type: "video",
						startTime: 0,
						duration: 240_000,
						trimStart: 0,
					},
					{
						id: "clip-right",
						mediaId: "hero8",
						type: "video",
						startTime: 180_000,
						duration: 240_000,
						trimStart: 120_000,
					},
				],
				transitions: [],
			},
			overlay: [],
		},
	};
	const editor = {
		timeline: {
			getTotalDuration: () => 480_000,
			subscribe: () => () => undefined,
		},
		scenes: {
			getActiveScene: () => scene,
			getActiveSceneOrNull: () => scene,
			subscribe: () => () => undefined,
		},
		project: {
			getActive: () => ({
				settings: { fps: { numerator: 30, denominator: 1 } },
			}),
		},
		media: {
			getAssets: () => [{ id: "hero8", source: { kind: "file" } }],
		},
		getHeadlessSession: () => null,
	} as unknown as EditorCore;

	const manager = new PlaybackManager(editor);

	manager.seek({ time: 177_000 as never });
	manager.play();
	await awaitPrewarmSettled();

	expect(warmUps).toEqual([
		{ mediaId: "hero8", time: 1, instanceKey: "main/clip-right" },
	]);
	manager.pause();
});

test("skips main-thread videoCache prewarm while Worker preview surface is attaching and retries through Worker once ready", async () => {
	const workerWarmUps: Array<{
		mediaId: string;
		time: number;
		instanceKey?: string;
	}> = [];
	videoCache.warmUp = async (request) => {
		warmUps.push({
			mediaId: request.mediaId,
			time: request.time,
			instanceKey: request.instanceKey,
		});
		return true;
	};
	globalThis.requestAnimationFrame = (() => 1) as typeof requestAnimationFrame;
	globalThis.cancelAnimationFrame = (() =>
		undefined) as typeof cancelAnimationFrame;
	let attaching = true;
	let ready = false;
	const workerSession = {
		surfaceKind: "offscreen-canvas" as const,
		attachOffscreenSurface: async () => undefined,
		setDecodeClockMediaId: () => undefined,
		getDecodeHeldSourceSeconds: () => null,
		getDecodeClockFeedEos: () => false,
		warmUp: async (request: {
			mediaId: string;
			time: number;
			instanceKey?: string;
		}) => {
			workerWarmUps.push(request);
			return true;
		},
	};
	const scene = {
		tracks: {
			main: {
				id: "main",
				elements: [
					{
						id: "clip-1",
						mediaId: "pano-1",
						type: "video",
						startTime: 0,
						duration: 120_000,
						trimStart: 0,
					},
					{
						id: "clip-2",
						mediaId: "pano-2",
						type: "video",
						startTime: 120_000,
						duration: 120_000,
						trimStart: 60_000,
					},
				],
				transitions: [],
			},
			overlay: [],
		},
	};
	const editor = {
		timeline: {
			getTotalDuration: () => 240_000,
			subscribe: () => () => undefined,
		},
		scenes: {
			getActiveScene: () => scene,
			getActiveSceneOrNull: () => scene,
			subscribe: () => () => undefined,
		},
		project: {
			getActive: () => ({
				settings: { fps: { numerator: 30, denominator: 1 } },
			}),
		},
		media: {
			getAssets: () => [
				{ id: "pano-1", source: { kind: "file" } },
				{ id: "pano-2", source: { kind: "file" } },
			],
		},
		renderer: {
			previewSurface: {
				isAttaching: (candidate: unknown) =>
					candidate === workerSession && attaching,
				isReady: (candidate: unknown) => candidate === workerSession && ready,
			},
		},
		getHeadlessSession: () => workerSession,
	} as unknown as EditorCore;
	const manager = new PlaybackManager(editor);

	manager.play();
	await awaitPrewarmSettled();
	expect(warmUps).toEqual([]);
	expect(workerWarmUps).toEqual([]);
	manager.pause();

	attaching = false;
	ready = true;
	manager.seek({ time: ZERO_MEDIA_TIME });
	manager.play();
	await awaitPrewarmSettled();
	expect(warmUps).toEqual([]);
	expect(workerWarmUps).toEqual([
		{ mediaId: "pano-1", time: 0, instanceKey: "main/clip-1" },
		{ mediaId: "pano-2", time: 0.5, instanceKey: "main/clip-2" },
	]);
	manager.pause();
});

test("prewarms t=0 and upcoming visible overlay-track video clips with qualified track instance keys", async () => {
	videoCache.warmUp = async (request) => {
		warmUps.push({
			mediaId: request.mediaId,
			time: request.time,
			instanceKey: request.instanceKey,
		});
		return true;
	};
	globalThis.requestAnimationFrame = (() => 1) as typeof requestAnimationFrame;
	globalThis.cancelAnimationFrame = (() =>
		undefined) as typeof cancelAnimationFrame;
	const scene = {
		tracks: {
			main: {
				id: "main",
				elements: [
					{
						id: "main-clip",
						mediaId: "main-media",
						type: "video",
						startTime: 0,
						duration: 480_000,
						trimStart: 0,
					},
				],
				transitions: [],
			},
			overlay: [
				{
					id: "overlay-pip",
					type: "video",
					hidden: false,
					muted: false,
					elements: [
						{
							id: "pip-origin",
							mediaId: "pip-media-0",
							type: "video",
							startTime: 0,
							duration: 120_000,
							trimStart: 60_000,
						},
						{
							id: "pip-upcoming",
							mediaId: "pip-media-1",
							type: "video",
							startTime: 180_000,
							duration: 120_000,
							trimStart: 240_000,
						},
					],
					transitions: [],
				},
				{
					id: "overlay-hidden",
					type: "video",
					hidden: true,
					muted: false,
					elements: [
						{
							id: "hidden-clip",
							mediaId: "pip-media-1",
							type: "video",
							startTime: 60_000,
							duration: 120_000,
							trimStart: 0,
						},
					],
					transitions: [],
				},
			],
		},
	};
	const editor = {
		timeline: {
			getTotalDuration: () => 480_000,
			subscribe: () => () => undefined,
		},
		scenes: {
			getActiveScene: () => scene,
			getActiveSceneOrNull: () => scene,
			subscribe: () => () => undefined,
		},
		project: {
			getActive: () => ({
				settings: { fps: { numerator: 30, denominator: 1 } },
			}),
		},
		media: {
			getAssets: () => [
				{ id: "main-media", source: { kind: "file" } },
				{ id: "pip-media-0", source: { kind: "file" } },
				{ id: "pip-media-1", source: { kind: "file" } },
			],
		},
		getHeadlessSession: () => null,
	} as unknown as EditorCore;

	const manager = new PlaybackManager(editor);
	manager.play();
	await awaitPrewarmSettled();

	expect(warmUps).toEqual([
		{ mediaId: "main-media", time: 0, instanceKey: "main/main-clip" },
		{
			mediaId: "pip-media-0",
			time: 0.5,
			instanceKey: "overlay-pip/pip-origin",
		},
		{
			mediaId: "pip-media-1",
			time: 2,
			instanceKey: "overlay-pip/pip-upcoming",
		},
	]);
	manager.pause();
});
