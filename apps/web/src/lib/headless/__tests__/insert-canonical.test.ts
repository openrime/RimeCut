import { expect, test } from "bun:test";
import { executeTimelineEditJson } from "rimecut-wasm";
import {
	createInMemoryEngine,
	type EditOutcome,
	type ProjectDocument,
} from "@rimecut/api/headless/host";
import { createHeadlessProjectAdapter } from "@/core/managers/headless-project-adapter";
import { CommandManager } from "@/core/managers/commands";
import { TimelineManager } from "@/core/managers/timeline-manager";
import { SelectionManager } from "@/core/managers/selection-manager";
import type { EditorCore } from "@/core";
import type { TScene } from "@/lib/timeline";
import { mediaTime, ZERO_MEDIA_TIME } from "@/lib/wasm";
import seed from "../../../../../../packages/api/__tests__/fixtures/timeline-edit-conformance.golden.json";

function emptyDocument(): ProjectDocument {
	const document = structuredClone(seed.seed) as unknown as ProjectDocument;
	const payload = document.scenes[0].payload as { scenePayload: TScene };
	payload.scenePayload.tracks.main.elements = [];
	payload.scenePayload.tracks.overlay = [];
	return {
		...document,
		currentSceneId: document.scenes[0].sceneId,
		renderSettings: {
			width: 1920,
			height: 1080,
			background: { type: "color", color: "#123456" },
		},
	};
}

test("real Rust WASM first insert changes scene and settings atomically with stable history", async () => {
	const document = emptyDocument();
	const session = await createInMemoryEngine({
		editExecutor: async (draft, command) =>
			JSON.parse(
				executeTimelineEditJson(JSON.stringify(draft), JSON.stringify(command)),
			) as EditOutcome,
	}).openSession({ document });
	const adapter = createHeadlessProjectAdapter(session);
	const editor = Object.create(null) as EditorCore;
	let activeScene = (document.scenes[0].payload as { scenePayload: TScene })
		.scenePayload;
	Object.assign(editor, {
		project: {
			getActive: () => ({ metadata: { id: document.projectId } }),
			getActiveOrNull: () => ({ metadata: { id: document.projectId } }),
		},
		scenes: {
			getActiveSceneOrNull: () => activeScene,
			getHeadlessAdapter: () => adapter,
		},
		media: {
			getAssets: () => [
				{ id: "media", type: "video", width: 320, height: 180, fps: 30 },
			],
		},
		selection: new SelectionManager(editor),
		command: new CommandManager(editor),
		timeline: new TimelineManager(editor),
	});
	const unsubscribe = adapter.subscribeScenePatches((patch) => {
		if (patch.kind !== "document") return;
		const currentSceneId = patch.currentSceneId ?? activeScene.id;
		const current = patch.scenes?.find((scene) => scene.id === currentSceneId);
		if (current) activeScene = current;
	});
	try {
		const before = await session.snapshot();
		await editor.timeline.insertElement({
			element: {
				type: "video",
				name: "Clip",
				mediaId: "media",
				startTime: mediaTime({ ticks: 120_000 }),
				duration: mediaTime({ ticks: 120_000 }),
				trimStart: ZERO_MEDIA_TIME,
				trimEnd: ZERO_MEDIA_TIME,
				sourceDuration: mediaTime({ ticks: 120_000 }),
				params: { opacity: 0.8 },
				effects: [
					{
						id: "fx",
						type: "brightness",
						enabled: true,
						params: { amount: 0.3 },
					},
				],
			},
			placement: { mode: "auto" },
		});
		const after = await session.snapshot();
		expect(after.revision.counter).toBe(before.revision.counter + 1);
		expect(after.renderSettings).toEqual({
			width: 320,
			height: 180,
			background: { type: "color", color: "#123456" },
			originalCanvasSize: { width: 320, height: 180 },
		});
		expect(activeScene.tracks.main.elements[0]).toMatchObject({
			startTime: 0,
			params: { opacity: 0.8 },
			effects: [
				{
					id: "fx",
					type: "brightness",
					enabled: true,
					params: { amount: 0.3 },
				},
			],
		});
		const selected = editor.selection.getSelectedElements();
		expect(selected).toEqual([
			{
				trackId: activeScene.tracks.main.id,
				elementId: activeScene.tracks.main.elements[0].id,
			},
		]);
		await editor.command.undo();
		const undone = await session.snapshot();
		expect(undone.scenes).toEqual(before.scenes);
		expect(undone.renderSettings).toEqual(before.renderSettings);
		expect(undone.timeline).toEqual(before.timeline);
		expect(editor.selection.getSelectedElements()).toEqual([]);
		await editor.command.redo();
		const redone = await session.snapshot();
		expect(redone.scenes).toEqual(after.scenes);
		expect(redone.renderSettings).toEqual(after.renderSettings);
		expect(editor.selection.getSelectedElements()).toEqual(selected);
	} finally {
		unsubscribe();
		await session.dispose();
	}
});
