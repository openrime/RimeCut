import { expect, test } from "bun:test";
import { executeTimelineEditJson } from "rimecut-wasm";
import type {
	ProjectDocument,
	TimelineEditCommand,
} from "@rimecut/api/headless";
import { createInMemoryEngine } from "@rimecut/api/headless/host";
import type { EditOutcome } from "@rimecut/api/headless/host";
import type { EditorCore } from "../../index";
import { CommandManager } from "../commands";
import { createHeadlessProjectAdapter } from "../headless-project-adapter";
import { SelectionManager } from "../selection-manager";
import { TimelineManager } from "../timeline-manager";
import {
	sceneWithTracks,
	textElement,
	textTrack,
} from "@/test-utils/factories";
import seed from "../../../../../../packages/api/__tests__/fixtures/timeline-edit-conformance.golden.json";

interface DeferredGate {
	promise: Promise<void>;
	resolve: () => void;
	reject: (error: Error) => void;
}

function deferred(): DeferredGate {
	let resolve!: () => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<void>((done, fail) => {
		resolve = done;
		reject = fail;
	});
	return { promise, resolve, reject };
}

async function fixture(gate?: DeferredGate) {
	const scene = sceneWithTracks({
		overlayTracks: [
			textTrack({
				id: "text-track",
				elements: [
					textElement({
						id: "title",
						params: { content: "Before", fontSize: 48 },
					}),
				],
			}),
		],
		overrides: { id: "scene-main" },
	});
	const document = structuredClone(seed.seed) as unknown as ProjectDocument;
	const wrapper = document.scenes[0].payload as Record<string, unknown>;
	wrapper.scenePayload = JSON.parse(JSON.stringify(scene));
	const entered = deferred();
	const commands: TimelineEditCommand[] = [];
	const outcomes: EditOutcome[] = [];
	const session = await createInMemoryEngine({
		editExecutor: async (draft, command) => {
			commands.push(command);
			entered.resolve();
			if (gate) await gate.promise;
			const outcome = JSON.parse(
				executeTimelineEditJson(JSON.stringify(draft), JSON.stringify(command)),
			) as EditOutcome;
			outcomes.push(outcome);
			return outcome;
		},
	}).openSession({ document });
	const adapter = createHeadlessProjectAdapter(session);
	let activeScene = scene;
	const editor = Object.create(null) as EditorCore;
	Object.assign(editor, {
		project: { getActiveOrNull: () => ({ metadata: { id: "project-main" } }) },
		scenes: {
			getActiveSceneOrNull: () => activeScene,
			getHeadlessAdapter: () => adapter,
		},
		selection: new SelectionManager(editor),
		command: new CommandManager(editor),
		timeline: new TimelineManager(editor),
	});
	const unsubscribe = adapter.subscribeScenePatches((patch) => {
		for (const change of patch.kind === "batch" ? patch.patches : [patch]) {
			if (change.kind === "document") {
				const projected = change.scenes?.find((entry) => entry.id === scene.id);
				if (projected) activeScene = projected;
			}
		}
	});
	editor.selection.setSelectedElements({
		elements: [{ trackId: "text-track", elementId: "title" }],
	});
	return {
		editor,
		session,
		commands,
		outcomes,
		entered,
		getScene: () => activeScene,
		dispose: async () => {
			unsubscribe();
			await session.dispose();
		},
	};
}

function preview(editor: EditorCore) {
	// Preview identity is resolved against committed tracks at settlement, not this stale hint.
	editor.timeline.previewElements({
		updates: [
			{
				trackId: "stale-preview-track",
				elementId: "title",
				updates: { params: { content: "After" } },
			},
		],
	});
}

function expectOverlay(editor: EditorCore) {
	expect(editor.timeline.getPreviewTextOverrides()).toEqual([
		{ elementId: "title", content: "After" },
	]);
	expect(editor.timeline.getPreviewElementPatches()).toEqual([
		{ elementId: "title", patch: { params: { content: "After" } } },
	]);
}

test("real Rust WASM text preview retains text and element overlays until Session settlement, then replaces params and supports history", async () => {
	const gate = deferred();
	const f = await fixture(gate);
	try {
		const before = await f.session.snapshot();
		const selection = f.editor.selection.getSnapshot();
		preview(f.editor);
		expectOverlay(f.editor);
		const committing = f.editor.timeline.commitPreview();
		await f.entered.promise;
		expectOverlay(f.editor);
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.getScene().tracks.overlay[0].elements[0].params).toEqual({
			content: "Before",
			fontSize: 48,
		});
		expect(f.editor.command.canUndo()).toBe(false);
		expect(f.commands).toHaveLength(1);
		expect(f.commands[0]).toMatchObject({
			kind: "timeline.batch",
			payload: {
				operations: [
					{
						kind: "timeline.set-params",
						payload: {
							elementId: "title",
							sourceTrackId: "text-track",
							mode: "replace",
							params: { content: "After" },
						},
					},
				],
			},
		});
		gate.resolve();
		await committing;
		expect(f.outcomes[0].status).toBe("applied");
		expect(f.editor.timeline.getPreviewTextOverrides()).toEqual([]);
		expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
		expect(f.getScene().tracks.overlay[0].elements[0].params).toEqual({
			content: "After",
		});
		expect(f.editor.selection.getSnapshot()).toEqual(selection);
		expect(f.editor.command.historyLength).toBe(1);
		const after = await f.session.snapshot();
		expect(after.revision.counter).toBe(before.revision.counter + 1);
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		expect(f.getScene().tracks.overlay[0].elements[0].params).toEqual({
			content: "Before",
			fontSize: 48,
		});
		await f.editor.command.redo();
		expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
		expect(f.editor.selection.getSnapshot()).toEqual(selection);
	} finally {
		gate.resolve();
		await f.dispose();
	}
});

test("executor rejection clears committing overlays and notifies without changing Session, history, or selection", async () => {
	const gate = deferred();
	const f = await fixture(gate);
	const notifications: Array<{ text: unknown; elements: unknown }> = [];
	const unsubscribe = f.editor.timeline.subscribe(() =>
		notifications.push({
			text: f.editor.timeline.getPreviewTextOverrides(),
			elements: f.editor.timeline.getPreviewElementPatches(),
		}),
	);
	try {
		const before = await f.session.snapshot();
		const selection = f.editor.selection.getSnapshot();
		preview(f.editor);
		const committing = f.editor.timeline.commitPreview();
		let failure: unknown;
		const rejected = committing.catch((error: unknown) => {
			failure = error;
		});
		await f.entered.promise;
		expectOverlay(f.editor);
		const notificationCount = notifications.length;
		gate.reject(new Error("executor unavailable"));
		await rejected;
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toContain("executor unavailable");
		expect(notifications.length).toBeGreaterThan(notificationCount);
		expect(notifications.at(-1)).toEqual({ text: [], elements: [] });
		expect(f.editor.timeline.getPreviewTextOverrides()).toEqual([]);
		expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.getScene().tracks.overlay[0].elements[0].params).toEqual({
			content: "Before",
			fontSize: 48,
		});
		expect(f.editor.selection.getSnapshot()).toEqual(selection);
		expect(f.editor.command.historyLength).toBe(0);
		expect(f.editor.command.canRedo()).toBe(false);
		expect((await f.session.undoEdit()).status).toBe("failed");
		expect(await f.session.snapshot()).toEqual(before);
	} finally {
		gate.resolve();
		unsubscribe();
		await f.dispose();
	}
});

test("rejects legacy mixed preview fields before clearing overlays or mutating the real adapter", async () => {
	const f = await fixture();
	try {
		const before = await f.session.snapshot();
		const selection = f.editor.selection.getSnapshot();
		f.editor.timeline.previewElements({
			updates: [
				{
					trackId: "text-track",
					elementId: "title",
					updates: { name: "After" },
				},
			],
		});
		expect(f.editor.timeline.isPreviewActive()).toBe(true);

		await expect(f.editor.timeline.commitPreview()).rejects.toThrow(
			"Mixed preview fields require typed intents; whole-scene snapshot commits are unsupported",
		);
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.editor.selection.getSnapshot()).toEqual(selection);
		expect(f.editor.command.historyLength).toBe(0);
		expect(f.editor.timeline.isPreviewActive()).toBe(true);
		expect(f.editor.timeline.getPreviewElementPatches()).toEqual([
			{ elementId: "title", patch: { name: "After" } },
		]);
		expect(f.getScene().tracks.overlay[0].elements[0].name).toBe("Text");
	} finally {
		await f.dispose();
	}
});

test("discarding text preview never invokes the real executor or changes committed state", async () => {
	const f = await fixture();
	try {
		const before = await f.session.snapshot();
		const selection = f.editor.selection.getSnapshot();
		preview(f.editor);
		expectOverlay(f.editor);
		f.editor.timeline.discardPreview();
		await f.editor.timeline.commitPreview();
		expect(f.commands).toEqual([]);
		expect(f.editor.timeline.getPreviewTextOverrides()).toEqual([]);
		expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.editor.selection.getSnapshot()).toEqual(selection);
		expect(f.editor.command.canUndo()).toBe(false);
	} finally {
		await f.dispose();
	}
});
