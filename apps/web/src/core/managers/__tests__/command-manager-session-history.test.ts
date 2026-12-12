import { describe, expect, test } from "bun:test";
import type { TimelineEditResult } from "@rimecut/api/headless";
import type { HeadlessProjectAdapter } from "../headless-project-adapter";
import { CommandManager } from "../commands";
import type { EditorCore } from "../../index";

function makeEditor(): EditorCore {
	return {
		scenes: { getActiveSceneOrNull: () => null },
		selection: {
			restoreSnapshot: () => {},
			getSnapshot: () => ({
				selectedElements: [],
				selectedKeyframes: [],
				keyframeSelectionAnchor: null,
				selectedMaskPoints: null,
				selectedTransition: null,
			}),
		},
		project: { getActiveOrNull: () => null },
	} as unknown as EditorCore;
}

const appliedResult = (): TimelineEditResult => ({
	status: "applied",
	commandId: "x",
	nextRevision: { counter: 9, hash: "0".repeat(64) },
	patch: { ops: [] },
	undoToken: "undo-x",
	document: {} as never,
});

const adapterByCalls = new WeakMap<string[], HeadlessProjectAdapter>();

function recordingAdapter(calls: string[]): HeadlessProjectAdapter {
	const existing = adapterByCalls.get(calls);
	if (existing) return existing;
	const adapter = {
		historyOwner: Symbol("test-history"),
		getHistoryState: () => ({ undoToken: "undo-x", redoToken: "undo-x" }),
		undoTimelineEdit: async () => {
			calls.push("undo");
			return appliedResult();
		},
		redoTimelineEdit: async () => {
			calls.push("redo");
			return appliedResult();
		},
	} as unknown as HeadlessProjectAdapter;
	adapterByCalls.set(calls, adapter);
	return adapter;
}

describe("CommandManager session history forwarding", () => {
	test("undo forwards to the adapter session history", async () => {
		const calls: string[] = [];
		const editor = makeEditor();
		editor.scenes.getHeadlessAdapter = () => recordingAdapter(calls);
		const manager = new CommandManager(editor as never);
		manager.pushProtocolEdit();
		expect(manager.canUndo()).toBe(true);

		await manager.undo();
		expect(calls).toEqual(["undo"]);
		expect(manager.canUndo()).toBe(false);
	});

	test("redo forwards to the adapter session history", async () => {
		const calls: string[] = [];
		const editor = makeEditor();
		editor.scenes.getHeadlessAdapter = () => recordingAdapter(calls);
		const manager = new CommandManager(editor as never);
		manager.pushProtocolEdit();
		await manager.undo();
		await manager.redo();
		expect(calls).toEqual(["undo", "redo"]);
	});

	test("failed undo keeps the Session history entry retryable", async () => {
		const editor = makeEditor();
		const adapter = {
			historyOwner: Symbol("failed-history"),
			undoTimelineEdit: async () => ({
				status: "failed",
				commandId: "x",
				error: {
					code: "project-command-rejected",
					message: "empty",
					detail: {},
				},
			}),
		} as unknown as HeadlessProjectAdapter;
		editor.scenes.getHeadlessAdapter = () => adapter;
		const manager = new CommandManager(editor as never);
		manager.pushProtocolEdit();
		await manager.undo();
		expect(manager.canUndo()).toBe(true);
	});

	test("history registered through a facade can be undone and redone through the raw adapter", async () => {
		const calls: string[] = [];
		const adapter = recordingAdapter(calls);
		const editor = makeEditor();
		let current = new Proxy(adapter, {});
		editor.scenes.getHeadlessAdapter = () => current;
		const manager = new CommandManager(editor);
		manager.pushProtocolEdit();

		current = adapter;
		await manager.undo();
		expect(manager.historyLength).toBe(0);
		expect(manager.canRedo()).toBe(true);
		await manager.redo();
		expect(manager.historyLength).toBe(1);
		expect(calls).toEqual(["undo", "redo"]);
	});

	test("independent facades of the same history unit are merged", () => {
		const adapter = recordingAdapter([]);
		const editor = makeEditor();
		editor.scenes.getHeadlessAdapter = () => new Proxy(adapter, {});
		const manager = new CommandManager(editor);
		manager.pushProtocolEdit();
		manager.pushProtocolEdit();
		expect(manager.historyLength).toBe(1);
	});

	test("explicit origins merge only within the same binding even with matching tokens", () => {
		const adapter = recordingAdapter([]);
		const editor = makeEditor();
		editor.scenes.getHeadlessAdapter = () => new Proxy(adapter, {});
		const manager = new CommandManager(editor);
		const origin = (source: HeadlessProjectAdapter) => ({
			adapter: new Proxy(source, {}),
			projectId: "project-test",
			sceneId: "scene-test",
			undoToken: "undo-x",
			previousSelection: editor.selection.getSnapshot(),
		});
		manager.pushProtocolEdit(undefined, origin(adapter));
		manager.pushProtocolEdit(undefined, origin(adapter));
		expect(manager.historyLength).toBe(1);
		manager.pushProtocolEdit(undefined, origin(recordingAdapter([])));
		expect(manager.historyLength).toBe(2);
	});

	for (const direction of ["undo", "redo"] as const) {
		test(`${direction} accepts a fresh facade throughout the operation`, async () => {
			const calls: string[] = [];
			const adapter = recordingAdapter(calls);
			const editor = makeEditor();
			editor.scenes.getHeadlessAdapter = () => new Proxy(adapter, {});
			const manager = new CommandManager(editor);
			manager.pushProtocolEdit();
			if (direction === "redo") await manager.undo();
			await manager[direction]();
			expect(calls).toEqual(direction === "undo" ? ["undo"] : ["undo", "redo"]);
			expect(manager.historyLength).toBe(direction === "undo" ? 0 : 1);
		});

		test(`${direction} rejects another binding even when its history token matches`, async () => {
			const calls: string[] = [];
			const otherCalls: string[] = [];
			const editor = makeEditor();
			let current = recordingAdapter(calls);
			editor.scenes.getHeadlessAdapter = () => current;
			const manager = new CommandManager(editor);
			manager.pushProtocolEdit();
			if (direction === "redo") await manager.undo();
			current = recordingAdapter(otherCalls);
			await manager[direction]();
			expect(otherCalls).toEqual([]);
			expect(manager.historyLength).toBe(direction === "undo" ? 1 : 0);
			expect(manager.canRedo()).toBe(direction === "redo");
		});

		test(`${direction} completing after a binding switch leaves host history and selection untouched`, async () => {
			const { promise: pending, resolve: finish } =
				Promise.withResolvers<TimelineEditResult>();
			const adapter = recordingAdapter([]);
			const editor = makeEditor();
			let current = adapter;
			editor.scenes.getHeadlessAdapter = () => current;
			let restored = 0;
			editor.selection.restoreSnapshot = () => {
				restored += 1;
			};
			const manager = new CommandManager(editor);
			const selection = editor.selection.getSnapshot();
			manager.pushProtocolEdit({
				previousSelection: selection,
				selectionOverride: selection,
			});
			if (direction === "redo") await manager.undo();
			restored = 0;
			adapter[direction === "undo" ? "undoTimelineEdit" : "redoTimelineEdit"] =
				() => pending;
			const work = manager[direction]();
			current = recordingAdapter([]);
			finish(appliedResult());
			await work;
			expect(manager.historyLength).toBe(direction === "undo" ? 1 : 0);
			expect(manager.canRedo()).toBe(direction === "redo");
			expect(restored).toBe(0);
		});
	}
});
