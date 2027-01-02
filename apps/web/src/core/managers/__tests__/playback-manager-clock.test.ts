import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as videoInstances from "@/services/renderer/scene-video-instances";
import type { MediaAsset } from "@/lib/media/types";
import type { EditorCore } from "@/core";
import { PlaybackManager } from "../playback-manager";
import { mt, sceneWithTracks, videoElement } from "@/test-utils/factories";
import { videoCache } from "@/services/video-cache/service";
import { WorkerPreviewSurfaceController } from "@/services/renderer/preview-surface-lifecycle";

let now = 0;
let nextTick: FrameRequestCallback | null = null;
const originalRaf = globalThis.requestAnimationFrame;
const originalCancelRaf = globalThis.cancelAnimationFrame;
let manager: InstanceType<typeof PlaybackManager> | null = null;

beforeEach(() => {
	now = 0;
	nextTick = null;
	vi.spyOn(performance, "now").mockImplementation(() => now);
	globalThis.requestAnimationFrame = (callback) => {
		nextTick = callback;
		return 1;
	};
	globalThis.cancelAnimationFrame = () => {
		nextTick = null;
	};
	// This suite tests host scheduling; Rust occurrence traversal has its own
	// conformance tests and does not require a generated WASM binary here.
	vi.spyOn(videoInstances, "collectSceneVideoInstances").mockReturnValue([
		{
			mediaId: "media",
			instanceKey: "main/clip",
			trackId: "track-main",
			elementId: "clip",
			parentOccurrenceId: "",
		},
	]);
	vi.spyOn(videoCache, "setPlaybackActive").mockImplementation(() => {});
});

afterEach(() => {
	manager?.pause();
	manager = null;
	vi.restoreAllMocks();
	globalThis.requestAnimationFrame = originalRaf;
	globalThis.cancelAnimationFrame = originalCancelRaf;
});

function tick(seconds: number) {
	now += seconds * 1000;
	const callback = nextTick;
	expect(callback).not.toBeNull();
	nextTick = null;
	callback?.(now);
}

async function playback(
	worker: boolean,
	duration = 10,
	hasVideo = true,
	clipDuration = duration,
) {
	let held = 1;
	let eos = false;
	const scene = sceneWithTracks({
		mainElements: hasVideo
			? [
					videoElement({
						id: "clip",
						mediaId: "media",
						duration: mt(clipDuration),
					}),
				]
			: [],
	});
	const session = {
		surfaceKind: "offscreen-canvas",
		attachOffscreenSurface: async () => {},
		detachSurface() {},
		setDecodeClockMediaId() {},
		getDecodeHeldSourceSeconds: () => held,
		getDecodeClockFeedEos: () => eos,
	};
	const previewSurface = new WorkerPreviewSurfaceController();
	if (worker)
		await previewSurface.attach({
			session,
			attach: async () => {},
			isCurrent: () => true,
			onReady() {},
			onFallback() {},
		});
	vi.spyOn(videoCache, "getHeldFrameSourceSeconds").mockImplementation(
		() => held,
	);
	vi.spyOn(videoCache, "isPipelineEos").mockImplementation(() => eos);
	// Only the manager interfaces consumed by this scheduling contract exist.
	const editor = {
		timeline: {
			getTotalDuration: () => mt(duration),
		} as EditorCore["timeline"],
		scenes: {
			getActiveScene: () => scene,
			getActiveSceneOrNull: () => scene,
		} as EditorCore["scenes"],
		project: {
			getActive: () => ({
				settings: { fps: { numerator: 30, denominator: 1 } },
			}),
		} as EditorCore["project"],
		media: { getAssets: (): MediaAsset[] => [] },
		renderer: { previewSurface } as EditorCore["renderer"],
		getHeadlessSession: () => (worker ? session : null),
	} as EditorCore;
	manager = new PlaybackManager(editor);
	manager.play();
	manager.syncPlaybackOrigin();
	return {
		manager,
		decode(seconds: number, feedEos = false) {
			held = seconds;
			eos = feedEos;
		},
	};
}

for (const worker of [false, true]) {
	describe(`${worker ? "Worker" : "main-thread"} playback clock`, () => {
		it("advances core ticks between project frames without losing elapsed time", async () => {
			const { manager } = await playback(worker);
			tick(0.01);
			expect(manager.getCurrentTime()).toBe(mt(0.01));
			tick(0.01);
			expect(manager.getCurrentTime()).toBe(mt(0.02));
		});

		it("preserves a source frontier between project frame boundaries", async () => {
			const { manager, decode } = await playback(worker);
			decode(1.01);
			tick(2);
			expect(manager.getCurrentTime()).toBe(mt(1.01));
			decode(1.05);
			tick(0.001);
			expect(manager.getCurrentTime()).toBe(mt(1.011));
			tick(0.5);
			expect(manager.getCurrentTime()).toBe(mt(1.05));
		});

		it("does not jump to the end when slow decoding outlasts the timeline duration", async () => {
			const { manager, decode } = await playback(worker);
			const seeks: number[] = [];
			manager.onSeek((time) => seeks.push(time));
			tick(2);
			expect(manager.getCurrentTime()).toBe(mt(1));
			decode(2);
			tick(9);
			expect(manager.getCurrentTime()).toBe(mt(2));
			expect(manager.getIsPlaying()).toBe(true);
			expect(seeks).toEqual([]);
			decode(3);
			tick(0.5);
			expect(manager.getCurrentTime()).toBe(mt(2.5));
		});

		it("finishes naturally after the final buffered frame", async () => {
			const { manager, decode } = await playback(worker);
			decode(10 - 1 / 30, true);
			tick(9.8);
			expect(manager.getIsPlaying()).toBe(true);
			tick(0.3);
			expect(manager.getCurrentTime()).toBe(mt(10));
			expect(manager.getIsPlaying()).toBe(false);
		});

		it("releases an exhausted source only after reaching its buffered tail", async () => {
			const { manager, decode } = await playback(worker);
			decode(2, true);
			tick(5);
			expect(manager.getCurrentTime()).toBe(mt(2));
			expect(manager.getIsPlaying()).toBe(true);
			tick(0.5);
			expect(manager.getCurrentTime()).toBe(mt(2.5));
			tick(8);
			expect(manager.getCurrentTime()).toBe(mt(10));
			expect(manager.getIsPlaying()).toBe(false);
		});

		it("crosses a clip boundary into a timeline gap without stalling", async () => {
			const { manager, decode } = await playback(worker, 10, true, 3);
			decode(3 - 1 / 30);
			tick(3.1);
			expect(manager.getCurrentTime()).toBe(mt(3.1));
			tick(1);
			expect(manager.getCurrentTime()).toBe(mt(4.1));
			expect(manager.getIsPlaying()).toBe(true);
		});

		it("uses wall time through a timeline without video", async () => {
			const { manager } = await playback(worker, 10, false);
			tick(3);
			expect(manager.getCurrentTime()).toBe(mt(3));
			tick(7);
			expect(manager.getIsPlaying()).toBe(false);
		});

		it("emits the exact sub-frame paused tick to update listeners on pause", async () => {
			const { manager } = await playback(worker, 10, false);
			const updates: number[] = [];
			manager.onUpdate((time) => updates.push(time));
			// Advance into frame 0 (initial frame notification), then advance mid-frame
			// without crossing to frame 1 (1/30s = 33.33ms).
			tick(0.005);
			expect(updates).toEqual([mt(0.005)]);
			tick(0.015);
			// Still inside frame 0, so throttled rAF has not notified yet.
			expect(updates).toEqual([mt(0.005)]);
			expect(manager.getCurrentTime()).toBe(mt(0.02));
			manager.pause();
			expect(updates).toEqual([mt(0.005), mt(0.02)]);
			// Repeated pause while already paused must not emit duplicate updates.
			manager.pause();
			expect(updates).toEqual([mt(0.005), mt(0.02)]);
		});

		it("syncClockForRafFrame advances before preview render and deduplicates the same VSync rAF callback", async () => {
			const { manager } = await playback(worker, 10, false);
			const updates: number[] = [];
			manager.onUpdate((time) => updates.push(time));

			// Simulate PreviewCanvas useRafLoop firing ahead of PlaybackManager's
			// own rAF callback with the exact same browser frameTime.
			now += 40;
			const rafTimestamp = now;
			manager.syncClockForRafFrame(rafTimestamp);
			expect(manager.getCurrentTime()).toBe(mt(0.04));
			expect(updates).toEqual([mt(0.04)]);

			// PlaybackManager's own rAF callback in the same VSync tick receives
			// the identical timestamp and must not advance a second time or emit a
			// duplicate update, while keeping the rAF timer scheduled.
			now += 5;
			const scheduledCallback = nextTick;
			expect(scheduledCallback).not.toBeNull();
			nextTick = null;
			scheduledCallback?.(rafTimestamp);
			expect(manager.getCurrentTime()).toBe(mt(0.04));
			expect(updates).toEqual([mt(0.04)]);
			expect(nextTick).not.toBeNull();

			// Next VSync tick with a newer timestamp advances normally.
			now += 35;
			const nextRafTimestamp = now;
			manager.syncClockForRafFrame(nextRafTimestamp);
			expect(manager.getCurrentTime()).toBe(mt(0.08));
			expect(updates).toEqual([mt(0.04), mt(0.08)]);
		});

		it("ceiling-aligns sub-tick decode frontiers so quantized requests never stall inside the held frame", async () => {
			const { manager, decode } = await playback(worker);
			// 59.94 fps in 90 kHz MP4 timescale: 1501 / 90000 = 2001.333... core ticks.
			// Nearest rounding gives 2001 ticks (1501/90000 - 2.78us), which falls
			// strictly inside [0, end - 1e-6) and would pin the playhead forever if
			// no lookahead is buffered. Ceiling alignment advances to 2002 ticks.
			const subTickFrontierSeconds = 1501 / 90_000;
			decode(subTickFrontierSeconds);
			tick(0.05);
			const clampedTicks = manager.getCurrentTime();
			expect(clampedTicks as number).toBe(2002);
			expect((clampedTicks as number) / 120_000).toBeGreaterThanOrEqual(
				subTickFrontierSeconds - 1e-6,
			);
		});
	});
}
