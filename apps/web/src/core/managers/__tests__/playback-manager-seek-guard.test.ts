import { describe, expect, it, vi, beforeEach, afterEach } from "bun:test";
import { PlaybackManager } from "../playback-manager";
import * as videoInstances from "@/services/renderer/scene-video-instances";
import { mt, sceneWithTracks, videoElement } from "@/test-utils/factories";
import type { EditorCore } from "@/core";
import { ZERO_MEDIA_TIME, type MediaTime } from "@/lib/wasm";
import { WorkerPreviewSurfaceController } from "@/services/renderer/preview-surface-lifecycle";
import { videoCache } from "@/services/video-cache/service";

async function attachedPreviewSurface(session: { detachSurface(): void }) {
	const previewSurface = new WorkerPreviewSurfaceController();
	await previewSurface.attach({
		session,
		attach: async () => {},
		isCurrent: () => true,
		onReady() {},
		onFallback() {},
	});
	return previewSurface;
}

beforeEach(() => {
	vi.spyOn(videoInstances, "collectSceneVideoInstances").mockImplementation(
		(scene) =>
			scene.tracks.main.elements.flatMap((element) =>
				element.type === "video"
					? [
							{
								mediaId: element.mediaId,
								instanceKey: `main/${element.id}`,
								trackId: scene.tracks.main.id,
								elementId: element.id,
								parentOccurrenceId: "",
							},
						]
					: [],
			),
	);
});

afterEach(() => vi.restoreAllMocks());

function createEditorStub({
	totalDuration = 10_000_000 as MediaTime,
}: {
	totalDuration?: MediaTime;
} = {}) {
	return {
		timeline: {
			getTotalDuration: () => totalDuration,
			subscribe: () => () => false,
		} as Pick<
			EditorCore["timeline"],
			"getTotalDuration" | "subscribe"
		> as EditorCore["timeline"],
		scenes: {
			subscribe: () => () => false,
			getActiveSceneOrNull: () => null,
		} as Pick<
			EditorCore["scenes"],
			"subscribe" | "getActiveSceneOrNull"
		> as EditorCore["scenes"],
		project: {
			getActive: () => ({
				settings: { fps: { numerator: 30, denominator: 1 } },
			}),
		} as EditorCore["project"],
		getHeadlessSession: () => null,
	} as Pick<EditorCore, "timeline" | "scenes" | "project"> as EditorCore;
}

describe("PlaybackManager.seek non-finite guard", () => {
	it("recovers a NaN seek time to the zero playhead instead of propagating", () => {
		const manager = new PlaybackManager(createEditorStub());
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		manager.seek({ time: Number.NaN as MediaTime });

		expect(manager.getCurrentTime() as number).toBe(0);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(String(warn.mock.calls[0][0])).toContain("non-finite");
	});

	it("recovers an undefined seek time (destructuring misuse) to zero", () => {
		const manager = new PlaybackManager(createEditorStub());
		vi.spyOn(console, "warn").mockImplementation(() => {});

		Reflect.apply(manager.seek, manager, [{ time: undefined }]);

		expect(manager.getCurrentTime() as number).toBe(0);
	});

	it("recovers an Infinity seek time to zero rather than clamping or crashing", () => {
		const manager = new PlaybackManager(createEditorStub());
		vi.spyOn(console, "warn").mockImplementation(() => {});

		manager.seek({ time: Number.POSITIVE_INFINITY as MediaTime });

		expect(manager.getCurrentTime() as number).toBe(0);
	});

	it("keeps normal finite seeks clamped to the timeline as before", () => {
		const manager = new PlaybackManager(
			createEditorStub({ totalDuration: 5_000_000 as MediaTime }),
		);

		manager.seek({ time: 2_000_000 as MediaTime });
		expect(manager.getCurrentTime() as number).toBe(2_000_000);

		manager.seek({ time: 9_000_000 as MediaTime });
		expect(manager.getCurrentTime() as number).toBe(5_000_000);

		manager.seek({ time: -1 as MediaTime });
		expect(manager.getCurrentTime() as number).toBe(0);
	});

	it("does not warn on finite seeks", () => {
		const manager = new PlaybackManager(createEditorStub());
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		manager.seek({ time: 1_500_000 as MediaTime });

		expect(warn).not.toHaveBeenCalled();
	});

	it("accepts ZERO_MEDIA_TIME identically to a literal zero", () => {
		const manager = new PlaybackManager(createEditorStub());
		manager.seek({ time: ZERO_MEDIA_TIME });
		expect(manager.getCurrentTime() as number).toBe(0);
	});
});

it("hands the worker decode clock to the clip selected by an explicit seek", async () => {
	const clockMediaIds: Array<string | null> = [];
	const clockInstanceKeys: Array<string | undefined> = [];
	const scene = sceneWithTracks({
		mainElements: [
			videoElement({
				id: "normal",
				mediaId: "normal-media",
				duration: 1_000_000 as MediaTime,
			}),
			videoElement({
				id: "pano",
				mediaId: "pano-media",
				startTime: 1_000_000 as MediaTime,
				duration: 1_000_000 as MediaTime,
			}),
		],
	});
	const session = {
		surfaceKind: "offscreen-canvas",
		attachOffscreenSurface: () => Promise.resolve(),
		setDecodeClockMediaId: (mediaId: string | null, instanceKey?: string) => {
			clockMediaIds.push(mediaId);
			clockInstanceKeys.push(instanceKey);
		},
		getDecodeHeldSourceSeconds: () => null,
		getDecodeClockFeedEos: () => false,
		detachSurface() {},
	};
	const previewSurface = await attachedPreviewSurface(session);
	const editor = {
		renderer: { previewSurface } as EditorCore["renderer"],
		timeline: {
			getTotalDuration: () => 2_000_000 as MediaTime,
			subscribe: () => () => false,
		} as Pick<
			EditorCore["timeline"],
			"getTotalDuration" | "subscribe"
		> as EditorCore["timeline"],
		scenes: {
			getActiveScene: () => scene,
			getActiveSceneOrNull: () => scene,
			subscribe: () => () => false,
		} as Pick<
			EditorCore["scenes"],
			"subscribe" | "getActiveSceneOrNull"
		> as EditorCore["scenes"],
		project: {
			getActive: () => ({
				settings: { fps: { numerator: 30, denominator: 1 } },
			}),
		} as EditorCore["project"],
		getHeadlessSession: () => session,
	} as Pick<EditorCore, "timeline" | "scenes" | "project"> as EditorCore;
	const manager = new PlaybackManager(editor);

	manager.seek({ time: 1_200_000 as MediaTime });

	expect(clockMediaIds).toEqual(["pano-media"]);
	expect(clockInstanceKeys).toEqual(["main/pano"]);
	manager.seek({ time: ZERO_MEDIA_TIME });
	expect(clockMediaIds).toEqual(["pano-media", "normal-media"]);
	manager.seek({ time: ZERO_MEDIA_TIME });
	// The attached Worker surface owns the clock on every seek, including
	// a repeat seek to the same clip: the
	// stub records each publication, while the real session dedupes equal
	// (mediaId, instanceKey) pairs before touching the decoder.
	expect(clockMediaIds).toEqual(["pano-media", "normal-media", "normal-media"]);
	expect(clockInstanceKeys).toEqual([
		"main/pano",
		"main/normal",
		"main/normal",
	]);
});

it("releases the worker decode clamp when the source ends before the clip", async () => {
	// The 25s clip outlives its source. Reaching the last buffered frame
	// releases the clamp so playback resumes naturally on wall time.
	const scene = sceneWithTracks({
		mainElements: [
			videoElement({
				id: "oversized",
				mediaId: "short-media",
				duration: mt(25),
			}),
		],
	});
	const session = {
		surfaceKind: "offscreen-canvas",
		attachOffscreenSurface: () => Promise.resolve(),
		setDecodeClockMediaId: () => {},
		getDecodeHeldSourceSeconds: () => 5.99,
		getDecodeClockFeedEos: () => true,
		detachSurface() {},
	};
	const previewSurface = await attachedPreviewSurface(session);
	const editor = {
		renderer: { previewSurface } as EditorCore["renderer"],
		timeline: {
			getTotalDuration: () => mt(25),
			subscribe: () => () => false,
		} as Pick<
			EditorCore["timeline"],
			"getTotalDuration" | "subscribe"
		> as EditorCore["timeline"],
		scenes: {
			getActiveScene: () => scene,
			getActiveSceneOrNull: () => scene,
			subscribe: () => () => false,
		} as Pick<
			EditorCore["scenes"],
			"subscribe" | "getActiveSceneOrNull"
		> as EditorCore["scenes"],
		project: {
			getActive: () => ({
				settings: { fps: { numerator: 25, denominator: 1 } },
			}),
		} as EditorCore["project"],
		getHeadlessSession: () => session,
	} as Pick<EditorCore, "timeline" | "scenes" | "project"> as EditorCore;
	const manager = new PlaybackManager(editor);
	manager.seek({ time: mt(6) });

	const originalRaf = globalThis.requestAnimationFrame;
	const originalCancelRaf = globalThis.cancelAnimationFrame;
	const raf: { nextTick: FrameRequestCallback | null } = { nextTick: null };
	let now = 0;
	vi.spyOn(performance, "now").mockImplementation(() => now);
	globalThis.requestAnimationFrame = (callback) => {
		raf.nextTick = callback;
		return 1;
	};
	globalThis.cancelAnimationFrame = () => {
		raf.nextTick = null;
	};
	try {
		manager.play();
		manager.syncPlaybackOrigin();
		now = 500;
		const callback = raf.nextTick;
		expect(callback).not.toBeNull();
		callback?.(now);
		expect(manager.getCurrentTime()).toBe(mt(6.5)); // elapsed ticks survive source-end release
		expect(manager.getIsPlaying()).toBe(true);
	} finally {
		manager.pause();
		globalThis.requestAnimationFrame = originalRaf;
		globalThis.cancelAnimationFrame = originalCancelRaf;
	}
});

it("waits for the next native pair through a late frame and releases at the clip end", () => {
	const scene = {
		tracks: {
			main: {
				elements: [
					{
						id: "pano",
						mediaId: "pano-media",
						type: "video",
						startTime: 0,
						duration: 12_000,
						trimStart: 0,
					},
				],
				transitions: [],
			},
			overlay: [],
		},
	};
	const editor = createEditorStub({ totalDuration: 12_000 as MediaTime });
	Object.assign(editor, { media: { getAssets: () => [] } });
	Object.assign(editor.scenes, {
		getActiveScene: () => scene,
		getActiveSceneOrNull: () => scene,
	});
	const manager = new PlaybackManager(editor);
	const originalRaf = globalThis.requestAnimationFrame;
	const originalCancelRaf = globalThis.cancelAnimationFrame;
	let tick!: FrameRequestCallback;
	globalThis.requestAnimationFrame = (callback) => {
		tick = callback;
		return 1;
	};
	globalThis.cancelAnimationFrame = () => {};
	const now = vi.spyOn(performance, "now").mockReturnValue(0);
	const clock = vi.spyOn(videoCache, "getNativePreviewClock").mockReturnValue({
		heldSeconds: 0,
		readySeconds: 0,
		sourceEnded: false,
	});
	try {
		manager.play();
		manager.syncPlaybackOrigin();
		now.mockReturnValue(160);
		tick(160);
		expect(manager.getIsPlaying()).toBe(true);
		expect(manager.getCurrentTime()).toBe(ZERO_MEDIA_TIME);

		clock.mockReturnValue({
			heldSeconds: 0,
			readySeconds: 1 / 30,
			sourceEnded: false,
		});
		now.mockReturnValue(210);
		tick(210);
		expect(manager.getCurrentTime()).toBe(4_000 as MediaTime);

		clock.mockReturnValue({
			heldSeconds: 2 / 30,
			readySeconds: 2 / 30,
			sourceEnded: true,
		});
		now.mockReturnValue(310);
		tick(310);
		expect(manager.getCurrentTime()).toBe(12_000 as MediaTime);
		expect(manager.getIsPlaying()).toBe(false);
	} finally {
		manager.pause();
		globalThis.requestAnimationFrame = originalRaf;
		globalThis.cancelAnimationFrame = originalCancelRaf;
		now.mockRestore();
		clock.mockRestore();
	}
});
