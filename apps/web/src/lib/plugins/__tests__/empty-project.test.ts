import { expect, test } from "bun:test";
import { isSafeEmptyProject } from "../empty-project";
import { buildDefaultScene } from "@/lib/scenes";
import { CURRENT_PROJECT_VERSION } from "@/services/storage/migrations";
import { DEFAULT_BACKGROUND_COLOR } from "@/lib/background/color";
import { DEFAULT_CANVAS_SIZE } from "@/lib/canvas/sizes";
import { DEFAULT_FPS } from "@/lib/fps/defaults";
test("recognizes only a known empty project and fails closed for unknown project data", () => {
	const scene = buildDefaultScene({ name: "Main scene", isMain: true });
	const project = {
		metadata: {
			id: "test",
			name: "Empty",
			duration: 0,
			createdAt: new Date(0),
			updatedAt: new Date(0),
		},
		scenes: [scene],
		currentSceneId: scene.id,
		settings: {
			fps: DEFAULT_FPS,
			canvasSize: DEFAULT_CANVAS_SIZE,
			canvasSizeMode: "preset",
			lastCustomCanvasSize: null,
			originalCanvasSize: null,
			background: { type: "color", color: DEFAULT_BACKGROUND_COLOR },
		},
		version: CURRENT_PROJECT_VERSION,
	};
	expect(isSafeEmptyProject(project, 0)).toBe(true);
	expect(
		isSafeEmptyProject({ ...project, unknownPluginData: { x: 1 } }, 0),
	).toBe(false);
	expect(isSafeEmptyProject(project, 1)).toBe(false);
	expect(
		isSafeEmptyProject(
			{ ...project, metadata: { ...project.metadata, pluginData: { x: 1 } } },
			0,
		),
	).toBe(false);
	expect(
		isSafeEmptyProject(
			{ ...project, settings: { ...project.settings, pluginData: { x: 1 } } },
			0,
		),
	).toBe(false);
	expect(
		isSafeEmptyProject(
			{ ...project, scenes: [{ ...scene, isMain: false }] },
			0,
		),
	).toBe(false);
	expect(isSafeEmptyProject({ ...project, projectSchemaVersion: 2 }, 0)).toBe(
		false,
	);
	expect(
		isSafeEmptyProject(
			{
				...project,
				scenes: [
					{
						...scene,
						tracks: { ...scene.tracks, overlay: [{ id: "unknown" }] },
					},
				],
			},
			0,
		),
	).toBe(false);
});
