import { describe, expect, test } from "bun:test";
import type {
	TimelineEditCommand,
	TimelineEditResult,
} from "@rimecut/api/headless";
import type { EditorCore } from "../../index";
import { TimelineManager } from "../timeline-manager";
import type { HeadlessProjectAdapter } from "../headless-project-adapter";
import { CommandManager } from "../commands";
import { ZERO_MEDIA_TIME, type MediaTime } from "@/lib/wasm";

const snapshot = {
	selectedElements: [{ trackId: "old-track", elementId: "old-element" }],
	selectedKeyframes: [],
	keyframeSelectionAnchor: null,
	selectedMaskPoints: null,
	selectedTransition: null,
};

function item(name: string) {
	return {
		trackId: "source-track",
		trackType: "video",
		element: {
			type: "video",
			name,
			mediaId: "media-1",
			startTime: 0,
			duration: 10,
			trimStart: 0,
			trimEnd: 0,
			params: {},
		},
	} as never;
}

function managerHarness(
	execute: (command: TimelineEditCommand) => Promise<TimelineEditResult>,
) {
	const calls: TimelineEditCommand[] = [];
	const scene = {
		id: "scene-main",
		tracks: {
			main: { id: "main", type: "video", name: "Main", elements: [] },
			overlay: [],
			audio: [],
		},
	};
	const adapter = {
		historyOwner: Symbol("test-history"),
		describeRevision: () => 0,
		executeTimelineEdit: async (command: TimelineEditCommand) => {
			calls.push(command);
			return execute(command);
		},
	} as unknown as HeadlessProjectAdapter;
	const selected: unknown[] = [];
	const editor = {
		project: { getActiveOrNull: () => ({ metadata: { id: "project-main" } }) },
		scenes: {
			getActiveSceneOrNull: () => scene,
			getHeadlessAdapter: () => adapter,
		},
		selection: {
			getSnapshot: () => structuredClone(snapshot),
			setSelectedElements: (value: unknown) => selected.push(value),
		},
		command: { pushProtocolEdit: () => {} },
	} as unknown as EditorCore;
	return { editor, timeline: new TimelineManager(editor), calls, selected };
}

function applied(command: TimelineEditCommand): TimelineEditResult {
	if (command.kind !== "timeline.paste") throw new Error("expected paste");
	const track = command.payload.tracks[0]!;
	return {
		status: "applied",
		commandId: command.commandId,
		nextRevision: { counter: 1, hash: "0".repeat(64) },
		patch: { ops: [] },
		undoToken: command.commandId,
		document: {
			scenes: [
				{
					sceneId: "scene-main",
					payload: {
						id: "scene-main",
						tracks: {
							main: { id: "main", type: "video", elements: [] },
							overlay: [
								{
									id: track.newTrackId,
									type: track.trackType,
									name: "Video 1",
									elements: track.elements.map((entry) => ({
										...entry.elementData,
										id: entry.newElementId,
									})),
								},
							],
							audio: [],
						},
					},
				},
			],
		} as never,
	};
}

describe("TimelineManager ordinary paste ownership", () => {
	test("queues paste commands and selects committed IDs in group/item order", async () => {
		const harness = managerHarness(async (command) => applied(command));
		const first = harness.timeline.pasteElements({
			time: 100 as MediaTime,
			items: [item("A1"), item("A2")],
		});
		const second = harness.timeline.pasteElements({
			time: 200 as MediaTime,
			items: [item("B1")],
		});
		const [firstResult, secondResult] = await Promise.all([first, second]);
		expect(harness.calls).toHaveLength(2);
		expect(firstResult).toHaveLength(2);
		expect(secondResult).toHaveLength(1);
		expect(harness.selected).toHaveLength(2);
		expect(firstResult.map((entry) => entry.elementId)).toEqual(
			harness.calls[0]!.kind === "timeline.paste"
				? harness.calls[0]!.payload.tracks[0]!.elements.map(
						(entry) => entry.newElementId,
					)
				: [],
		);
	});

	test("failure rejects atomically and does not poison the queue", async () => {
		let attempt = 0;
		const harness = managerHarness(async (command) => {
			attempt += 1;
			if (attempt === 1)
				return {
					status: "failed",
					commandId: command.commandId,
					error: { code: "payload-invalid", message: "bad paste" },
				} as never;
			return applied(command);
		});
		await expect(
			harness.timeline.pasteElements({
				time: ZERO_MEDIA_TIME,
				items: [item("bad")],
			}),
		).rejects.toThrow("timeline.paste rejected");
		await expect(
			harness.timeline.pasteElements({
				time: ZERO_MEDIA_TIME,
				items: [item("good")],
			}),
		).resolves.toHaveLength(1);
		expect(attempt).toBe(2);
		expect(harness.selected).toHaveLength(1);
	});
	test("a committed in-flight paste retains origin history after navigation without publishing stale selection", async () => {
		let release!: () => void;
		let started!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const dispatched = new Promise<void>((resolve) => {
			started = resolve;
		});
		let committed: TimelineEditResult | undefined;
		const harness = managerHarness(async (command) => {
			started();
			await gate;
			const result = applied(command);
			if (result.status !== "applied")
				throw new Error("applied fixture required");
			committed = {
				...result,
				document: { ...result.document, projectId: "project-origin" },
			};
			return committed;
		});
		const commands = new CommandManager(harness.editor);
		Object.assign(harness.editor, {
			command: commands,
			project: {
				getActiveOrNull: () => ({ metadata: { id: "project-origin" } }),
			},
		});
		const pending = harness.timeline.pasteElements({
			time: ZERO_MEDIA_TIME,
			items: [item("navigating")],
		});
		await dispatched;
		harness.editor.scenes.getActiveSceneOrNull = () =>
			({ id: "scene-other" }) as never;
		release();
		const pasted = await pending;
		expect(pasted).toHaveLength(1);
		expect(harness.selected).toEqual([]);
		expect(commands.historyLength).toBe(1);
		const entry = commands.getHistoryEntries()[0];
		expect(entry).toMatchObject({
			protocolEdit: true,
			protocolProjectId: "project-origin",
			sceneId: "scene-main",
			previousSceneId: "scene-main",
		});
		expect(entry?.selectionOverride).toBeUndefined();
		const adapter = harness.editor.scenes.getHeadlessAdapter();
		if (!adapter || !committed)
			throw new Error("committed origin Session required");
		adapter.undoTimelineEdit = async () => committed as TimelineEditResult;
		await commands.undo();
		expect(commands.historyLength).toBe(0);
		expect(commands.getRedoEntries()).toHaveLength(1);
		expect(harness.selected).toEqual([]);
	});
});
