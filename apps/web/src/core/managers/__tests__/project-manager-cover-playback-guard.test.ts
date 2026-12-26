import { describe, expect, spyOn, test } from "bun:test";
import { EditorCore } from "@/core";
import type { TProject } from "@/lib/project/types";
import type { TScene } from "@/lib/timeline/types";
import { mediaTimeFromSeconds } from "@/lib/wasm";
import { CanvasRenderer } from "@/services/renderer/canvas-renderer";
import * as projectCoverRenderer from "@/services/renderer/project-cover-renderer";
import type { PreparedSceneFrame } from "@/services/renderer/scene-frame-adapter";
import { storageService } from "@/services/storage/service";
import { sceneWithTracks, videoElement } from "@/test-utils/factories";
import { ProjectManager } from "../project-manager";

function buildActiveScene(): TScene {
	const duration = mediaTimeFromSeconds({ seconds: 5 });
	const zero = mediaTimeFromSeconds({ seconds: 0 });
	return sceneWithTracks({
		mainElements: [
			videoElement({
				id: "clip-1",
				name: "8k-clip.osv",
				mediaId: "media-1",
				startTime: zero,
				duration,
				trimStart: zero,
				trimEnd: zero,
			}),
		],
		overrides: { id: "scene-cover-guard", name: "Main", isMain: true },
	});
}

function buildProject(scene: TScene): TProject {
	return {
		metadata: {
			id: "project-cover-guard",
			name: "Cover Guard",
			thumbnail: "data:image/jpeg;base64,existing-cover",
			duration: mediaTimeFromSeconds({ seconds: 5 }),
			createdAt: new Date(0),
			updatedAt: new Date(0),
		},
		scenes: [scene],
		currentSceneId: scene.id,
		settings: {
			fps: { numerator: 30, denominator: 1 },
			canvasSize: { width: 1920, height: 1080 },
			background: { type: "color", color: "#000000" },
		},
		version: 1,
	};
}

function installOffscreenCanvasStub(): () => void {
	const context = {
		clearRect: () => undefined,
		putImageData: () => undefined,
		drawImage: () => undefined,
	};
	class TestOffscreenCanvas {
		width: number;
		height: number;
		constructor(width: number, height: number) {
			this.width = width;
			this.height = height;
		}
		getContext() {
			return context;
		}
	}
	const original = Object.getOwnPropertyDescriptor(
		globalThis,
		"OffscreenCanvas",
	);
	Object.defineProperty(globalThis, "OffscreenCanvas", {
		value: TestOffscreenCanvas,
		configurable: true,
		writable: true,
	});
	return () => {
		if (original) {
			Object.defineProperty(globalThis, "OffscreenCanvas", original);
		} else {
			Reflect.deleteProperty(globalThis, "OffscreenCanvas");
		}
	};
}

function buildPreparedCoverFrame(onRelease: () => void): PreparedSceneFrame {
	return {
		frame: {
			width: 1920,
			height: 1080,
			clear: { color: [0, 0, 0, 1] },
			items: [
				{
					type: "layer",
					textureId: "tex-1",
					transform: {
						centerX: 960,
						centerY: 540,
						width: 1920,
						height: 1080,
						rotationDegrees: 0,
						flipX: false,
						flipY: false,
					},
					opacity: 1,
					blendMode: "normal",
					effectPassGroups: [],
				},
			],
			time: 0,
			frameIndex: 0,
		},
		textures: [],
		diagnostics: [],
		audio: [],
		release: onRelease,
	};
}

describe("ProjectManager saveCurrentProject playback/scrubbing cover guard", () => {
	test("skips project cover capture while scrubbing and still persists the project with its existing cover", async () => {
		const editor = EditorCore.getInstance();
		const scene = buildActiveScene();
		const project = buildProject(scene);
		const savedProjects: TProject[] = [];
		let prepareCalls = 0;
		let renderCoverCalls = 0;

		const prepareSpy = spyOn(
			CanvasRenderer.prototype,
			"prepareAsync",
		).mockImplementation(async () => {
			prepareCalls += 1;
			return buildPreparedCoverFrame(() => undefined);
		});
		const renderCoverSpy = spyOn(
			projectCoverRenderer,
			"renderProjectCover",
		).mockImplementation(async () => {
			renderCoverCalls += 1;
			return "data:image/jpeg;base64,new-cover";
		});
		const spies = [
			prepareSpy,
			renderCoverSpy,
			spyOn(editor.playback, "getIsPlaying").mockReturnValue(false),
			spyOn(editor.playback, "getIsScrubbing").mockReturnValue(true),
			spyOn(editor.scenes, "getScenes").mockReturnValue([scene]),
			spyOn(editor.scenes, "getActiveSceneOrNull").mockReturnValue(scene),
			spyOn(storageService, "saveProject").mockImplementation(
				async ({ project: next }) => {
					savedProjects.push(next);
				},
			),
		];
		try {
			const manager = new ProjectManager(editor);
			manager.setActiveProject({ project });
			await manager.saveCurrentProject();

			expect(prepareCalls).toBe(0);
			expect(renderCoverCalls).toBe(0);
			expect(savedProjects).toHaveLength(1);
			expect(savedProjects[0]?.metadata.thumbnail).toBe(
				"data:image/jpeg;base64,existing-cover",
			);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});

	test("aborts renderProjectCover, releases prepared resources, and preserves existing cover if playback starts during prepareAsync", async () => {
		const editor = EditorCore.getInstance();
		const scene = buildActiveScene();
		const project = buildProject(scene);
		const savedProjects: TProject[] = [];
		let playing = false;
		let prepareCalls = 0;
		let releaseCalls = 0;
		let disposeCalls = 0;
		let renderCoverCalls = 0;
		const restoreCanvas = installOffscreenCanvasStub();
		const prepareEntered = Promise.withResolvers<void>();
		const prepareGate = Promise.withResolvers<void>();

		const prepareSpy = spyOn(
			CanvasRenderer.prototype,
			"prepareAsync",
		).mockImplementation(async () => {
			prepareCalls += 1;
			prepareEntered.resolve();
			await prepareGate.promise;
			return buildPreparedCoverFrame(() => {
				releaseCalls += 1;
			});
		});
		const disposeSpy = spyOn(
			CanvasRenderer.prototype,
			"dispose",
		).mockImplementation(() => {
			disposeCalls += 1;
		});
		const renderCoverSpy = spyOn(
			projectCoverRenderer,
			"renderProjectCover",
		).mockImplementation(async () => {
			renderCoverCalls += 1;
			return "data:image/jpeg;base64,new-cover";
		});
		const spies = [
			prepareSpy,
			disposeSpy,
			renderCoverSpy,
			spyOn(editor.playback, "getIsPlaying").mockImplementation(() => playing),
			spyOn(editor.playback, "getIsScrubbing").mockReturnValue(false),
			spyOn(editor.playback, "getCurrentTime").mockReturnValue(
				mediaTimeFromSeconds({ seconds: 0 }),
			),
			spyOn(editor.timeline, "getLastFrameTime").mockReturnValue(
				mediaTimeFromSeconds({ seconds: 5 }),
			),
			spyOn(editor.media, "getAssets").mockReturnValue([]),
			spyOn(editor.scenes, "getScenes").mockReturnValue([scene]),
			spyOn(editor.scenes, "getActiveSceneOrNull").mockReturnValue(scene),
			spyOn(storageService, "saveProject").mockImplementation(
				async ({ project: next }) => {
					savedProjects.push(next);
				},
			),
		];
		try {
			const manager = new ProjectManager(editor);
			manager.setActiveProject({ project });

			const saving = manager.saveCurrentProject();
			await prepareEntered.promise;
			expect(prepareCalls).toBe(1);
			playing = true;
			prepareGate.resolve();
			await saving;

			expect(renderCoverCalls).toBe(0);
			expect(releaseCalls).toBe(1);
			expect(disposeCalls).toBe(1);
			expect(savedProjects).toHaveLength(1);
			expect(savedProjects[0]?.metadata.thumbnail).toBe(
				"data:image/jpeg;base64,existing-cover",
			);
		} finally {
			for (const spy of spies) spy.mockRestore();
			restoreCanvas();
		}
	});
});
