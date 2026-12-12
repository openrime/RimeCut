import { describe, expect, mock, spyOn, test } from "bun:test";
import { EditorCore } from "@/core";
import type { TProject } from "@/lib/project/types";
import { mediaTimeFromSeconds } from "@/lib/wasm";
import { ProjectManager } from "../project-manager";

const project = {
	metadata: {
		id: "exit",
		name: "Exit",
		duration: 0,
		createdAt: new Date(0),
		updatedAt: new Date(0),
	},
	scenes: [],
	currentSceneId: "",
	settings: {
		fps: { numerator: 30, denominator: 1 },
		canvasSize: { width: 1920, height: 1080 },
		background: { type: "color", color: "#000" },
	},
	version: 1,
} as unknown as TProject;

describe("ProjectManager exit coordination", () => {
	test("flushes, invalidates, and tears down once for concurrent exits", async () => {
		const calls: string[] = [];
		const flushGate = Promise.withResolvers<void>();
		const editor = {
			save: {
				flush: async () => {
					calls.push("flush:start");
					await flushGate.promise;
					calls.push("flush:end");
				},
			},
			media: {
				cancelMediaAssetBackgroundTasks: () => calls.push("media:cancel"),
				clearAllAssets: () => calls.push("media:clear"),
			},
			scenes: { clearScenes: () => calls.push("scenes:clear") },
			command: { clear: () => calls.push("command:clear") },
		} as unknown as EditorCore;
		const manager = new ProjectManager(editor);
		manager.setActiveProject({ project });
		const first = manager.exitProject();
		const second = manager.exitProject();
		expect(second).toBe(first);
		expect(manager.getActive()).toBe(project);
		expect(calls).toEqual(["media:cancel", "flush:start"]);
		flushGate.resolve();
		await Promise.all([first, second]);
		expect(calls).toEqual([
			"media:cancel",
			"flush:start",
			"flush:end",
			"media:clear",
			"scenes:clear",
			"command:clear",
		]);
		expect(manager.getActiveOrNull()).toBeNull();
	});

	test("deduplicates beforeunload preparation with a later explicit exit", async () => {
		let flushes = 0;
		let cancellations = 0;
		const editor = {
			save: {
				flush: async () => {
					flushes += 1;
				},
			},
			media: {
				cancelMediaAssetBackgroundTasks: () => {
					cancellations += 1;
				},
				clearAllAssets: () => undefined,
			},
			scenes: { clearScenes: () => undefined },
			command: { clear: () => undefined },
		} as unknown as EditorCore;
		const manager = new ProjectManager(editor);
		manager.setActiveProject({ project });
		await Promise.all([manager.prepareExit(), manager.exitProject()]);
		expect(flushes).toBe(1);
		expect(cancellations).toBe(1);
	});

	test("still closes exactly once when the exit flush fails", async () => {
		let clears = 0;
		const editor = {
			save: {
				flush: async () => {
					throw new Error("save failed");
				},
			},
			media: {
				cancelMediaAssetBackgroundTasks: () => undefined,
				clearAllAssets: () => {
					clears += 1;
				},
			},
			scenes: { clearScenes: () => undefined },
			command: { clear: () => undefined },
		} as unknown as EditorCore;
		const manager = new ProjectManager(editor);
		manager.setActiveProject({ project });
		await manager.exitProject();
		expect(manager.getActiveOrNull()).toBeNull();
		expect(clears).toBe(1);
	});
});

test("coalesces playback viewport changes and saves the position at pause", () => {
	let playing = true;
	const pauseTime = mediaTimeFromSeconds({ seconds: 17 });
	const editor = EditorCore.getInstance();
	const getIsPlaying = spyOn(
		editor.playback,
		"getIsPlaying",
	).mockImplementation(() => playing);
	const getCurrentTime = spyOn(
		editor.playback,
		"getCurrentTime",
	).mockReturnValue(pauseTime);
	const markDirty = spyOn(editor.save, "markDirty").mockImplementation(
		() => {},
	);
	try {
		const manager = new ProjectManager(editor);
		manager.setActiveProject({ project });
		const changed = mock(() => {});
		manager.subscribe(changed);
		const first = {
			zoomLevel: 1,
			scrollLeft: 50,
			playheadTime: mediaTimeFromSeconds({ seconds: 1 }),
		};
		const latest = { ...first, scrollLeft: 100 };
		manager.setTimelineViewState({ viewState: first });
		manager.setTimelineViewState({ viewState: latest });
		expect(manager.getTimelineViewState()).toEqual(latest);
		expect(manager.getActive()).toBe(project);
		expect(markDirty).not.toHaveBeenCalled();
		expect(changed).not.toHaveBeenCalled();

		playing = false;
		manager.flushTimelineViewState();
		manager.flushTimelineViewState();
		expect(manager.getActive()?.timelineViewState).toEqual({
			...latest,
			playheadTime: pauseTime,
		});
		expect(markDirty).toHaveBeenCalledTimes(1);
		expect(changed).toHaveBeenCalledTimes(1);
	} finally {
		getIsPlaying.mockRestore();
		getCurrentTime.mockRestore();
		markDirty.mockRestore();
	}
});
