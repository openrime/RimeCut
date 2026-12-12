import { afterEach, expect, spyOn, test } from "bun:test";
import {
	executeProjectTransactionJson,
	executeTimelineEditJson,
	reapplyProjectDocumentDeltaJson,
} from "rimecut-wasm";
import type { ProjectTransactionOutcome } from "@rimecut/api/headless";
import type { EditOutcome } from "@rimecut/api/headless/host";
import { SelectionManager } from "@/core/managers/selection-manager";
import type { ProjectDocument } from "@rimecut/api/headless";
import { createInMemoryEngine } from "@rimecut/api/headless/host";
import { EditorCore } from "@/core";
import { TimelineManager } from "@/core/managers/timeline-manager";
import { ScenesManager } from "@/core/managers/scenes-manager";
import { CommandManager } from "@/core/managers/commands";
import { ProjectManager } from "@/core/managers/project-manager";
import {
	createHeadlessProjectAdapter,
	withHeadlessCommandCapture,
} from "@/core/managers/headless-project-adapter";
import {
	createToolContext,
	withToolCommandOrigin,
} from "../tools/tool-context";
import { asDurableTool } from "../agent-runtime";
import { createAddTextTool } from "../tools/element/add-text";
import { adaptPluginSkill } from "../skills";
import type { TScene } from "@/lib/timeline";
import type { TProject } from "@/lib/project/types";

const seed: ProjectDocument = {
	projectId: "origin-test",
	schemaVersion: 2,
	revision: { counter: 0, hash: "0".repeat(64) },
	metadata: {
		title: "origin",
		createdAtMs: 0,
		updatedAtMs: 0,
		host: { platform: "test", appVersion: "0" },
	},
	providers: {},
	media: [],
	scenes: [],
	timeline: {
		durationMicroseconds: 1,
		frameRateNumerator: 30,
		frameRateDenominator: 1,
		sampleRate: 48000,
		channels: 2,
	},
};
const provider = { providerId: "test.provider", capabilityVersion: "v1" };
afterEach(() => {
	restoreGetInstance?.();
	restoreGetInstance = undefined;
});
let restoreGetInstance: (() => void) | undefined;

async function fixture() {
	const session = await createInMemoryEngine().openSession({ document: seed });
	const adapter = createHeadlessProjectAdapter(session);
	const editor = {
		getHeadlessSession: () => session,
		project: {
			headlessAdapter: adapter,
			async write(this: { headlessAdapter: typeof adapter }) {
				await Promise.resolve();
				return this.headlessAdapter.setProvider("test/v1", provider);
			},
		},
	} as unknown as EditorCore;
	const ctx = createToolContext(() => editor);
	return { session, adapter, editor, ctx };
}

test("delayed facade manager continuation captures a real commit", async () => {
	const { session, ctx } = await fixture();
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const capture = withHeadlessCommandCapture(session, (origin) =>
		withToolCommandOrigin(origin, session, async () => {
			const editor = ctx.editor();
			await gate;
			return (
				editor.project as unknown as { write(): Promise<unknown> }
			).write();
		}),
	);
	release();
	expect((await capture).commits).toMatchObject([{ before: 0, after: 1 }]);
});

test("raw UI during tool wait is unowned and delayed agent cannot rebase", async () => {
	const { session, adapter, ctx } = await fixture();
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const capture = withHeadlessCommandCapture(session, (origin) =>
		withToolCommandOrigin(origin, session, async () => {
			await gate;
			return (
				ctx.editor().project as unknown as {
					write(): Promise<{ status: string }>;
				}
			).write();
		}),
	);
	await adapter.setProvider("ui/v1", provider);
	release();
	const result = await capture;
	expect(result.value.status).toBe("failed");
	expect(result.commits).toEqual([]);
	expect(session.describe().revision.counter).toBe(1);
	expect(session.describe().providers["test/v1"]).toBeUndefined();
});

test("stale undo and redo reject before session history side effects", async () => {
	const { session, adapter } = await fixture();
	for (const direction of ["undo", "redo"] as const) {
		const undo = spyOn(session, "undoEdit");
		const redo = spyOn(session, "redoEdit");
		const capture = await withHeadlessCommandCapture(
			session,
			async (origin) => {
				await adapter.setProvider(`ui-${direction}/v1`, provider);
				return origin(() =>
					direction === "undo"
						? adapter.undoTimelineEdit()
						: adapter.redoTimelineEdit(),
				);
			},
		);
		expect(capture.value.status).toBe("failed");
		expect(undo).not.toHaveBeenCalled();
		expect(redo).not.toHaveBeenCalled();
		undo.mockRestore();
		redo.mockRestore();
	}
});

test("plugin durable result awaits actual commit and carries receipt; failures propagate", async () => {
	const { session, adapter, editor } = await fixture();
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	(editor as unknown as { timeline: unknown }).timeline = {
		headlessAdapter: adapter,
		async updateElements(this: { headlessAdapter: typeof adapter }) {
			await gate;
			const result = await this.headlessAdapter.setProvider(
				"plugin/v1",
				provider,
			);
			if (result.status === "failed") throw new Error(result.error.message);
		},
	};
	const getInstanceSpy = spyOn(EditorCore, "getInstance").mockReturnValue(
		editor,
	);
	restoreGetInstance = () => getInstanceSpy.mockRestore();
	const skill = adaptPluginSkill({
		id: "test",
		name: "test",
		description: "test",
		toolFactories: [
			{
				name: "plugin-write",
				description: "write",
				parameters: {},
				hostUndoable: true,
				annotations: { readOnly: false, executionMode: "serial" },
				async execute(_args, host) {
					await host.updateElements({ updates: [] });
					return { success: true, message: "committed", undoable: true };
				},
			},
		],
	});
	expect(skill.tools![0]).toHaveProperty("hostUndoable", true);
	const tool = asDurableTool(skill.tools![0]);
	expect(tool).not.toHaveProperty("hostUndoable");
	let settled = false;
	const work = tool.execute({}).then((result) => {
		settled = true;
		return result;
	});
	await Promise.resolve();
	expect(settled).toBe(false);
	expect(session.describe().revision.counter).toBe(0);
	release();
	const result = await work;
	expect(result.receipt?.stateChange).toEqual({
		before: { scopeId: "origin-test", version: "0" },
		after: { scopeId: "origin-test", version: "1" },
	});
	expect(result.result).not.toHaveProperty("undoable");
	// This fixture deliberately replaces the in-process manager failure boundary.
	const timeline = editor.timeline as unknown as {
		updateElements(): Promise<void>;
	};
	timeline.updateElements = async () => {
		throw new Error("commit failed");
	};
	await expect(tool.execute({})).rejects.toThrow("commit failed");
});

const sceneSeed: TScene = {
	id: "scene-1",
	name: "Scene",
	isMain: true,
	tracks: {
		main: {
			id: "main",
			name: "Main",
			type: "video",
			muted: false,
			hidden: false,
			elements: [],
		},
		overlay: [],
		audio: [],
	},
	bookmarks: [],
	createdAt: new Date(0),
	updatedAt: new Date(0),
};
const projectSettings: TProject["settings"] = {
	fps: { numerator: 30, denominator: 1 },
	canvasSize: { width: 1920, height: 1080 },
	background: { type: "color", color: "#000000" },
};

/**
 * Real managers over a real in-memory Session. `projectTransactions` swaps the
 * stub project facade for the production ProjectManager so project-level tools
 * exercise the actual transaction path.
 */
async function createEditorHarness({
	projectTransactions = false,
}: {
	projectTransactions?: boolean;
} = {}) {
	const session = await createInMemoryEngine({
		editExecutor: async (document, command) =>
			JSON.parse(
				executeTimelineEditJson(
					JSON.stringify(document),
					JSON.stringify(command),
				),
			) as EditOutcome,
		...(projectTransactions
			? {
					projectTransactionExecutor: async (document, payload) =>
						JSON.parse(
							executeProjectTransactionJson(
								JSON.stringify(document),
								JSON.stringify(payload),
							),
						) as ProjectTransactionOutcome,
					projectTransactionHistoryExecutor: async (
						document,
						delta,
						direction,
					) =>
						JSON.parse(
							reapplyProjectDocumentDeltaJson(
								JSON.stringify(document),
								JSON.stringify(delta),
								direction,
							),
						) as ProjectTransactionOutcome,
				}
			: {}),
	}).openSession({ document: seed });
	const adapter = createHeadlessProjectAdapter(session);
	const scene = structuredClone(sceneSeed);
	const settings = structuredClone(projectSettings);
	const project: TProject = {
		scenes: [scene],
		currentSceneId: scene.id,
		settings,
		metadata: {
			id: seed.projectId,
			name: "origin",
			duration: 0 as TProject["metadata"]["duration"],
			createdAt: new Date(0),
			updatedAt: new Date(0),
		},
		version: 1,
	};
	let draft = false;
	const editor = {
		getHeadlessSession: () => session,
		project: {
			getActive: () => project,
			getActiveOrNull: () => project,
			setActiveProject: ({ project: next }: { project: TProject }) =>
				Object.assign(project, next),
			beginSettingsDraft() {
				draft = true;
			},
			getSettingsDraft: () =>
				draft ? { before: settings, after: settings } : null,
			consumeSettingsDraft() {
				draft = false;
				return { before: settings, after: settings };
			},
			discardSettingsDraft() {
				draft = false;
			},
		},
		selection: { getSnapshot: () => ({}), applySelectionPatch: () => ({}) },
		save: { markDirty() {} },
		media: { getAssets: () => [] },
	} as unknown as EditorCore;
	const projectManager = projectTransactions
		? new ProjectManager(editor)
		: null;
	if (projectManager) Object.assign(editor, { project: projectManager });
	Object.assign(editor, {
		selection: new SelectionManager(editor),
		scenes: new ScenesManager(editor),
		timeline: new TimelineManager(editor),
		command: new CommandManager(editor),
	});
	editor.scenes.initializeScenes({ scenes: [scene], currentSceneId: scene.id });
	editor.scenes.attachHeadlessSession(adapter);
	if (projectManager) {
		projectManager.setActiveProject({ project });
		projectManager.attachHeadlessSession(adapter);
	}
	await adapter.upsertScene(scene);
	// Scene publication follows the canonical currentSceneId, not the local seed.
	await adapter.setCurrentScene(scene.id);
	return { session, adapter, editor, project, scene };
}

function useEditorInstance(editor: EditorCore): void {
	const getInstanceSpy = spyOn(EditorCore, "getInstance").mockReturnValue(
		editor,
	);
	restoreGetInstance = () => getInstanceSpy.mockRestore();
}

test("add_text durable wrapper captures real managers asynchronous transaction", async () => {
	const { session, editor } = await createEditorHarness();
	useEditorInstance(editor);
	const result = await asDurableTool(
		createAddTextTool(createToolContext(() => editor)),
	).execute({ content: "owned text", startTime: 0, duration: 1 });
	expect(result.result.success).toBe(true);
	expect(result.receipt?.stateChange).toEqual({
		before: { scopeId: "origin-test", version: "2" },
		after: { scopeId: "origin-test", version: "3" },
	});
	const snapshot = await session.snapshot();
	expect(JSON.stringify(snapshot.scenes)).toContain("owned text");
	expect(editor.selection.getSelectedElements()).toHaveLength(1);
	await session.dispose();
});

test("add_text on an empty project undoes and redoes through the raw editor", async () => {
	const { session, editor } = await createEditorHarness();
	useEditorInstance(editor);
	expect(editor.command.historyLength).toBe(0);
	const before = await session.snapshot();
	expect(JSON.stringify(before.scenes)).not.toContain("owned text");

	const result = await asDurableTool(
		createAddTextTool(createToolContext(() => editor)),
	).execute({ content: "owned text", startTime: 0, duration: 1 });
	expect(result.result.success).toBe(true);
	expect(editor.command.historyLength).toBe(1);
	expect(editor.command.canUndo()).toBe(true);
	expect(editor.command.canRedo()).toBe(false);
	const selected = editor.selection.getSelectedElements();
	expect(selected).toHaveLength(1);
	expect(JSON.stringify(await session.snapshot())).toContain("owned text");

	// Raw UI undo, exactly as Ctrl+Z reaches CommandManager.
	await editor.command.undo();
	expect(editor.command.historyLength).toBe(0);
	expect(editor.command.canRedo()).toBe(true);
	expect(editor.selection.getSelectedElements()).toEqual([]);
	expect(JSON.stringify((await session.snapshot()).scenes)).not.toContain(
		"owned text",
	);

	await editor.command.redo();
	expect(editor.command.historyLength).toBe(1);
	expect(editor.command.canRedo()).toBe(false);
	expect(editor.selection.getSelectedElements()).toEqual(selected);
	expect(JSON.stringify(await session.snapshot())).toContain("owned text");
	await session.dispose();
});

test("project transaction started through the tool facade undoes through the raw editor", async () => {
	const { session, editor } = await createEditorHarness({
		projectTransactions: true,
	});
	useEditorInstance(editor);
	const ctx = createToolContext(() => editor);
	const tool = asDurableTool({
		name: "update-project-settings",
		description: "update project fps",
		parameters: {},
		annotations: { readOnly: false, executionMode: "serial" },
		async execute() {
			await ctx.editor().project.updateSettings({
				settings: { fps: { numerator: 24, denominator: 1 } },
			});
			return { success: true, message: "fps set to 24" };
		},
	});
	const result = await tool.execute({});
	expect(result.result.success).toBe(true);
	expect(result.receipt?.stateChange).toEqual({
		before: { scopeId: "origin-test", version: "2" },
		after: { scopeId: "origin-test", version: "3" },
	});
	expect((await session.snapshot()).timeline.frameRateNumerator).toBe(24);
	expect(editor.command.historyLength).toBe(1);
	expect(editor.command.canUndo()).toBe(true);

	await editor.command.undo();
	expect((await session.snapshot()).timeline.frameRateNumerator).toBe(30);
	expect(editor.command.historyLength).toBe(0);
	expect(editor.command.canRedo()).toBe(true);

	await editor.command.redo();
	expect((await session.snapshot()).timeline.frameRateNumerator).toBe(24);
	expect(editor.command.historyLength).toBe(1);
	await session.dispose();
});

test("rebinding a real adapter does not let old history undo the current Session", async () => {
	const { session, adapter, editor } = await createEditorHarness();
	useEditorInstance(editor);
	await asDurableTool(
		createAddTextTool(createToolContext(() => editor)),
	).execute({ content: "owned text", startTime: 0, duration: 1 });
	const before = await session.snapshot();
	const nextAdapter = createHeadlessProjectAdapter(session);
	expect(nextAdapter.historyOwner).not.toBe(adapter.historyOwner);
	editor.scenes.attachHeadlessSession(nextAdapter);
	const undo = spyOn(session, "undoEdit");
	try {
		await editor.command.undo();
		expect(undo).not.toHaveBeenCalled();
		expect(editor.command.historyLength).toBe(1);
		expect(await session.snapshot()).toEqual(before);
	} finally {
		undo.mockRestore();
		await session.dispose();
	}
});

test("durable tools fence captured and newly acquired facades after project navigation", async () => {
	for (const captureBeforeWait of [true, false]) {
		const { session: sessionA, editor, ctx } = await fixture();
		const sessionB = await createInMemoryEngine().openSession({
			document: { ...seed, projectId: "project-b" },
		});
		const adapterB = createHeadlessProjectAdapter(sessionB);
		const getInstanceSpy = spyOn(EditorCore, "getInstance").mockReturnValue(
			editor,
		);
		restoreGetInstance = () => getInstanceSpy.mockRestore();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tool = asDurableTool({
			name: "delayed-project-write",
			description: "write",
			parameters: {},
			annotations: { readOnly: false, executionMode: "serial" },
			async execute() {
				const captured = captureBeforeWait ? ctx.editor() : undefined;
				await gate;
				// The fixture exposes a deliberately delayed manager operation.
				const project = (captured ?? ctx.editor()).project as unknown as {
					write(): Promise<unknown>;
				};
				await project.write();
				return { success: true, message: "written" };
			},
		});
		const work = tool.execute({});
		editor.getHeadlessSession = () => sessionB;
		Object.assign(editor.project, { headlessAdapter: adapterB });
		release();
		await expect(work).rejects.toThrow("Agent command session changed");
		expect(sessionA.describe().revision.counter).toBe(0);
		expect(sessionB.describe().revision.counter).toBe(0);
		expect(sessionA.describe().providers).toEqual({});
		expect(sessionB.describe().providers).toEqual({});
		getInstanceSpy.mockRestore();
		restoreGetInstance = undefined;
	}
});
