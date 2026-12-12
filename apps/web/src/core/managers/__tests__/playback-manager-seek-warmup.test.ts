import { afterEach, expect, test } from "bun:test";
import type { EditorCore } from "@/core";
import { WorkerPreviewSurfaceController } from "@/services/renderer/preview-surface-lifecycle";
import { videoCache } from "@/services/video-cache/service";
import { PlaybackManager } from "../playback-manager";
const warmUps: Array<{
	mediaId: string;
	time?: number;
	instanceKey?: string;
}> = [];
const originalRequestAnimationFrame = globalThis.requestAnimationFrame;
const originalCancelAnimationFrame = globalThis.cancelAnimationFrame;

afterEach(() => {
	warmUps.length = 0;
	globalThis.requestAnimationFrame = originalRequestAnimationFrame;
	globalThis.cancelAnimationFrame = originalCancelAnimationFrame;
});
function makeEditor(session: unknown): EditorCore {
	const element = {
		id: "video-element",
		mediaId: "clock-media",
		type: "video",
		startTime: 0,
		duration: 6_000_000,
		trimStart: 0,
	};
	const scene = {
		tracks: { main: { id: "main", elements: [element] }, overlay: [] },
	};
	return {
		timeline: {
			getTotalDuration: () => 6_000_000,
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
			getAssets: () => [{ id: "clock-media", source: { kind: "file" } }],
		},
		renderer: { previewSurface: new WorkerPreviewSurfaceController() },
		getHeadlessSession: () => session,
	} as unknown as EditorCore;
}

test("seeking while playing re-warms the worker clock pipeline to the seek target", async () => {
	const sessionWarmUps: Array<{
		mediaId: string;
		time: number;
		instanceKey?: string;
	}> = [];
	const session = {
		attachOffscreenSurface: () => undefined,
		surfaceKind: "offscreen-canvas" as const,
		setDecodeClockMediaId: () => undefined,
		getDecodeHeldSourceSeconds: () => null,
		getDecodeClockFeedEos: () => false,
		warmUp: async (request: { mediaId: string; time: number }) => {
			sessionWarmUps.push(request);
			return true;
		},
	};
	globalThis.requestAnimationFrame = (() => 1) as typeof requestAnimationFrame;
	globalThis.cancelAnimationFrame = (() =>
		undefined) as typeof cancelAnimationFrame;
	const editor = makeEditor(session);
	await editor.renderer.previewSurface.attach({
		session: { detachSurface() {} },
		attach: async () => {},
		isCurrent: () => true,
		onReady() {},
		onFallback() {},
	});
	// The session bound to the actual Preview surface owns decode-clock routing.
	await editor.renderer.previewSurface.attach({
		session: Object.assign(session, { detachSurface() {} }),
		attach: async () => {},
		isCurrent: () => true,
		onReady() {},
		onFallback() {},
	});
	const manager = new PlaybackManager(editor);
	manager.play();
	// Drain play()'s prewarms so only the seek-driven warmUp remains.
	await new Promise((r) => setTimeout(r, 0));
	sessionWarmUps.length = 0;

	// Seek while playing must immediately point the worker decode pipeline
	// at the seek target's source time. Without this, cancelPendingSeeks()
	// resets the pipeline and it re-fills from the pre-seek position; the
	// decode clamp then pins the playhead at the seek point forever.
	manager.seek({ time: 3_600_000 as never });
	await Promise.allSettled([]);
	expect(sessionWarmUps).toContainEqual({
		mediaId: "clock-media",
		time: 30,
		instanceKey: "main/video-element",
	});
	manager.pause();
});

test("does not warm the main cache while the Worker preview owner is attaching", async () => {
	const calls: string[] = [];
	const warmGate = Promise.withResolvers<boolean>();
	const attachGate = Promise.withResolvers<void>();
	const session = {
		attachOffscreenSurface() {},
		detachSurface() {},
		surfaceKind: "offscreen-canvas" as const,
		warmUp: () => {
			calls.push("worker");
			return warmGate.promise;
		},
	};
	const editor = makeEditor(session);
	const manager = new PlaybackManager(editor);
	const original = videoCache.warmUp;
	videoCache.warmUp = async () => {
		calls.push("main");
		return true;
	};
	const request = {
		mediaId: "clock-media",
		source: { kind: "file" as const, file: new File([], "clip.mp4") },
		time: 3,
		instanceKey: "main/video-element",
	};
	try {
		const attaching = editor.renderer.previewSurface.attach({
			session,
			attach: () => attachGate.promise,
			isCurrent: () => true,
			onReady() {},
			onFallback() {},
		});
		expect(await manager.warmVideoFrame(request)).toBe(false);
		expect(calls).toEqual([]);
		attachGate.resolve();
		await attaching;
		const warming = manager.warmVideoFrame(request);
		editor.renderer.previewSurface.release(session);
		warmGate.resolve(true);
		expect(await warming).toBe(false);
		expect(await manager.warmVideoFrame(request)).toBe(true);
		expect(calls).toEqual(["worker", "main"]);
	} finally {
		videoCache.warmUp = original;
	}
});

test("seeking while paused does not warm the worker clock pipeline", async () => {
	const sessionWarmUps: Array<{ mediaId: string; time: number }> = [];
	const session = {
		attachOffscreenSurface: () => undefined,
		surfaceKind: "offscreen-canvas" as const,
		setDecodeClockMediaId: () => undefined,
		getDecodeHeldSourceSeconds: () => null,
		getDecodeClockFeedEos: () => false,
		warmUp: async (request: { mediaId: string; time: number }) => {
			sessionWarmUps.push(request);
			return true;
		},
	};
	globalThis.requestAnimationFrame = (() => 1) as typeof requestAnimationFrame;
	globalThis.cancelAnimationFrame = (() =>
		undefined) as typeof cancelAnimationFrame;
	const manager = new PlaybackManager(makeEditor(session));
	manager.seek({ time: 3_600_000 as never });
	await Promise.allSettled([]);
	// A paused seek does not drive the decode clock; the next play() or the
	// first render warms the pipeline instead.
	expect(sessionWarmUps).toEqual([]);
});
