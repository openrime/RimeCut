import { expect, test } from "bun:test";
import { executeTimelineEditJson } from "rimecut-wasm";
import {
	createInMemoryEngine,
	type EditOutcome,
	type HeadlessSession,
	type ProjectDocument,
	type ProjectPatch,
	type TimelineEditCommand,
} from "@rimecut/api/headless/host";
import type { TScene } from "@/lib/timeline";
import type { EditorCore } from "@/core";
import { CommandManager } from "@/core/managers/commands";
import {
	createHeadlessProjectAdapter,
	withHeadlessCommandCapture,
} from "@/core/managers/headless-project-adapter";
import { SelectionManager } from "@/core/managers/selection-manager";
import { TimelineManager } from "@/core/managers/timeline-manager";
import seed from "../../../../../../packages/api/__tests__/fixtures/timeline-edit-conformance.golden.json";
import {
	createToolContext,
	withToolCommandOrigin,
} from "@/lib/ai/tools/tool-context";

type Json = Record<string, unknown>;
interface SceneJson extends Json {
	id: string;
	name: string;
	isMain: boolean;
	order: number;
	tracks: {
		main: { id: string; elements: Json[] };
		overlay: Array<{ id: string; elements: Json[] }>;
		audio: Array<{ id: string; elements: Json[] }>;
	};
}
interface CanonicalFixture {
	session: HeadlessSession;
	document: ProjectDocument;
	events: Array<{ type: string; patch?: ProjectPatch }>;
	dispose: () => Promise<void>;
}

function scenePayload(document: ProjectDocument, sceneId: string): SceneJson {
	const ref = document.scenes.find((entry) => entry.sceneId === sceneId);
	if (!ref) throw new Error(`missing scene ${sceneId}`);
	const payload = ref.payload as Json;
	return (payload.scenePayload ?? payload) as unknown as SceneJson;
}

function canonicalDocument(): ProjectDocument {
	const base = structuredClone(seed.seed) as unknown as ProjectDocument;
	const source = structuredClone(scenePayload(base, "scene-main"));
	source.id = "linked";
	source.name = "Linked source";
	source.isMain = false;
	source.order = 1;
	source.tracks.main = {
		id: "source-main",
		elements: [
			{
				id: "source-text",
				type: "text",
				name: "Source text",
				startTime: 0,
				duration: 240000,
				trimStart: 0,
				trimEnd: 0,
				params: { content: "Before", fontSize: 48, keep: "opaque" },
				sourceOpaque: { keep: [1, 2, 3] },
			},
		],
	};
	const main = structuredClone(source);
	main.id = "main";
	main.name = "Main";
	main.isMain = true;
	main.order = 0;
	main.tracks.main = {
		id: "main-track",
		elements: [
			{
				id: "linked-template",
				type: "template-clip",
				name: "Linked template",
				startTime: 0,
				duration: 240000,
				trimStart: 0,
				trimEnd: 0,
				params: { opacity: 0.75 },
				templateId: "linked",
				templateScene: structuredClone(source),
				templateMeta: {
					name: "Linked source",
					thumbnail: "",
					editableTexts: [],
				},
				clipOpaque: { preserve: true },
			},
		],
	};
	const mainRef = base.scenes[0];
	const scenes: ProjectDocument["scenes"] = [
		{
			...mainRef,
			sceneId: "main",
			payload: {
				sceneId: "main",
				ownerFeatureId: "rimecut.timeline",
				payloadSchemaVersion: 1,
				payloadHash: "main",
				wrapperOpaque: { from: "main" },
				scenePayload: main,
			},
		},
		{
			...mainRef,
			sceneId: "linked",
			payload: {
				sceneId: "linked",
				ownerFeatureId: "rimecut.timeline",
				payloadSchemaVersion: 1,
				payloadHash: "linked",
				wrapperOpaque: { from: "linked" },
				scenePayload: source,
			},
		},
	];
	return {
		...base,
		scenes,
		currentSceneId: "linked",
		revision: { counter: 0, hash: "0".repeat(64) },
	};
}

async function openCanonical(): Promise<CanonicalFixture> {
	const document = canonicalDocument();
	const session = await createInMemoryEngine({
		editExecutor: async (draft, command) =>
			JSON.parse(
				executeTimelineEditJson(JSON.stringify(draft), JSON.stringify(command)),
			) as EditOutcome,
	}).openSession({ document });
	const events: CanonicalFixture["events"] = [];
	const subscription = session.subscribe((event) => {
		if (event.type === "project-patched")
			events.push(event as CanonicalFixture["events"][number]);
	});
	return {
		session,
		document,
		events,
		dispose: async () => {
			subscription.unsubscribe();
			await session.dispose();
		},
	};
}

function command(
	commandId: string,
	sceneId: string,
	params: Json,
	extras: Json = {},
): TimelineEditCommand {
	return {
		kind: "timeline.set-params",
		commandId,
		expectedRevision: 0,
		sceneId,
		...extras,
		payload: {
			payloadVersion: 1,
			elementId: "source-text",
			sourceTrackId: "source-main",
			mode: "replace",
			params,
		},
	} as TimelineEditCommand;
}

async function apply(fixture: CanonicalFixture, edit: TimelineEditCommand) {
	return fixture.session.executeEdit({
		...edit,
		expectedRevision: fixture.session.describe().revision.counter,
	});
}

function storedScene(document: ProjectDocument, sceneId: string): Json {
	const ref = document.scenes.find((entry) => entry.sceneId === sceneId);
	if (!ref) throw new Error(`missing scene ${sceneId}`);
	return structuredClone(ref.payload) as Json;
}

test("Rust WASM linked-source params replace commits source and main template snapshots atomically through result, event, undo and redo", async () => {
	const f = await openCanonical();
	try {
		const before = await f.session.snapshot();
		const beforeMain = storedScene(before, "main");
		const beforeLinked = storedScene(before, "linked");
		const result = await apply(
			f,
			command("linked-params", "linked", { content: "After" }),
		);
		expect(result.status).toBe("applied");
		if (result.status !== "applied") return;
		expect(result.document.scenes).toHaveLength(2);
		expect(storedScene(result.document, "linked")).toMatchObject({
			wrapperOpaque: { from: "linked" },
		});
		const linked = scenePayload(result.document, "linked");
		expect(linked.tracks.main.elements[0]).toMatchObject({
			params: { content: "After" },
			sourceOpaque: { keep: [1, 2, 3] },
		});
		const main = scenePayload(result.document, "main");
		expect(main.tracks.main.elements[0]).toMatchObject({
			clipOpaque: { preserve: true },
			templateScene: {
				id: "linked",
				tracks: { main: { elements: [{ params: { content: "After" } }] } },
			},
		});
		expect(main.tracks.main.elements[0].templateScene).toEqual(linked);
		expect(f.events).toHaveLength(1);
		expect(f.events[0].patch?.ops).toHaveLength(2);
		expect(f.events[0].patch?.ops.map((op) => op.path).sort()).toEqual([
			"/scenes/0/payload",
			"/scenes/1/payload",
		]);
		const omitted = scenePayload(result.document, "linked").tracks.main
			.elements[0].params as Json;
		expect(omitted).toEqual({ content: "After" });
		const undone = await f.session.undoEdit();
		expect(undone.status).toBe("applied");
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		expect(storedScene(await f.session.snapshot(), "main")).toEqual(beforeMain);
		expect(storedScene(await f.session.snapshot(), "linked")).toEqual(
			beforeLinked,
		);
		const redone = await f.session.redoEdit();
		expect(redone.status).toBe("applied");
		expect((await f.session.snapshot()).scenes).toEqual(result.document.scenes);
	} finally {
		await f.dispose();
	}
});

test("Rust WASM linked-source edits preserve group and merge history while propagating every snapshot", async () => {
	const f = await openCanonical();
	try {
		const before = await f.session.snapshot();
		await f.session.beginEditGroup("linked gesture");
		await apply(
			f,
			command("group-1", "linked", { content: "One", first: true }),
		);
		await apply(
			f,
			command("group-2", "linked", { content: "Two", second: true }),
		);
		await f.session.endEditGroup();
		expect((await f.session.undoEdit()).status).toBe("applied");
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		expect((await f.session.redoEdit()).status).toBe("applied");
		const mergedBefore = await f.session.snapshot();
		await apply(
			f,
			command("merge-1", "linked", { content: "Three" }, { mergeKey: "drag" }),
		);
		await apply(
			f,
			command("merge-2", "linked", { content: "Four" }, { mergeKey: "drag" }),
		);
		expect((await f.session.undoEdit()).status).toBe("applied");
		expect((await f.session.snapshot()).scenes).toEqual(mergedBefore.scenes);
	} finally {
		await f.dispose();
	}
});

test("Rust WASM batch rejects a later missing element without partially committing an earlier params operation", async () => {
	const f = await openCanonical();
	try {
		const before = await f.session.snapshot();
		const result = await apply(f, {
			kind: "timeline.batch",
			commandId: "batch-invalid-later",
			expectedRevision: 0,
			sceneId: "linked",
			payload: {
				payloadVersion: 1,
				operations: [
					{
						kind: "timeline.set-params",
						payload: {
							payloadVersion: 1,
							elementId: "source-text",
							sourceTrackId: "source-main",
							mode: "replace",
							params: { content: "Partial" },
						},
					},
					{
						kind: "timeline.set-params",
						payload: {
							payloadVersion: 1,
							elementId: "missing",
							sourceTrackId: "source-main",
							mode: "replace",
							params: { content: "Nope" },
						},
					},
				],
			},
		} as TimelineEditCommand);
		expect(result.status).toBe("failed");
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.events).toEqual([]);
	} finally {
		await f.dispose();
	}
});

test("TimelineManager ignores missing refs, keeps the last duplicate params, and recordHistory false clears redo without recording", async () => {
	const f = await openCanonical();
	let active = scenePayload(f.document, "linked") as unknown as TScene;
	const adapter = createHeadlessProjectAdapter(f.session);
	const editor = Object.create(null) as EditorCore;
	Object.assign(editor, {
		scenes: {
			getActiveSceneOrNull: () => active,
			getHeadlessAdapter: () => adapter,
		},
		selection: new SelectionManager(editor),
		command: new CommandManager(editor),
		timeline: new TimelineManager(editor),
		project: {
			getActive: () => ({ metadata: { id: f.document.projectId } }),
			getActiveOrNull: () => ({ metadata: { id: f.document.projectId } }),
		},
		media: { getAssets: () => [] },
	});
	const unsubscribe = adapter.subscribeScenePatches((patch) => {
		if (patch.kind !== "document") return;
		const current = patch.scenes?.find(
			(scene) => scene.id === (patch.currentSceneId ?? active.id),
		);
		if (current) active = current;
	});
	try {
		await editor.timeline.updateElements({
			updates: [
				{
					trackId: "source-main",
					elementId: "source-text",
					patch: { params: { content: "History" } },
				},
			],
		});
		await editor.command.undo();
		expect(editor.command.canRedo()).toBe(true);
		await editor.timeline.updateElements({
			pushHistory: false,
			updates: [
				{
					trackId: "missing-track",
					elementId: "missing",
					patch: { params: { content: "ignored" } },
				},
				{
					trackId: "source-main",
					elementId: "source-text",
					patch: { params: { content: "First", removed: true } },
				},
				{
					trackId: "source-main",
					elementId: "source-text",
					patch: { params: { content: "Last" } },
				},
			],
		});
		expect(active.tracks.main.elements[0].params).toEqual({ content: "Last" });
		expect(editor.command.historyLength).toBe(0);
		expect(editor.command.canRedo()).toBe(false);
		expect((await f.session.undoEdit()).status).toBe("failed");
		expect((await f.session.redoEdit()).status).toBe("failed");
	} finally {
		unsubscribe();
		await f.dispose();
	}
});

test("rapid scalar commits serialize against fresh revisions and hydrate nested template scene dates", async () => {
	const f = await openCanonical();
	let active = scenePayload(f.document, "linked") as unknown as TScene;
	let publishedMain: TScene | undefined;
	const adapter = createHeadlessProjectAdapter(f.session);
	const editor = Object.create(null) as EditorCore;
	Object.assign(editor, {
		project: {
			getActiveOrNull: () => ({ metadata: { id: f.document.projectId } }),
		},
		scenes: {
			getActiveSceneOrNull: () => active,
			getHeadlessAdapter: () => adapter,
		},
		selection: new SelectionManager(editor),
		command: new CommandManager(editor),
		timeline: new TimelineManager(editor),
	});
	const unsubscribe = adapter.subscribeScenePatches((patch) => {
		if (patch.kind !== "document") return;
		const current = patch.scenes?.find(
			(scene) => scene.id === (patch.currentSceneId ?? active.id),
		);
		if (current) active = current;
		publishedMain = patch.scenes?.find((scene) => scene.id === "main");
	});
	try {
		const before = await f.session.snapshot();
		const update = (content: string) =>
			editor.timeline.updateElements({
				updates: [
					{
						trackId: "source-main",
						elementId: "source-text",
						patch: { params: { content } },
					},
				],
			});
		const settings = adapter.updateSettings({ frameRateNumerator: 25 });
		await Promise.all([settings, update("One"), update("Two")]);
		expect((await f.session.snapshot()).revision.counter).toBe(
			before.revision.counter + 3,
		);
		expect(active.tracks.main.elements[0].params).toEqual({ content: "Two" });
		expect(editor.command.historyLength).toBe(2);
		expect(active.createdAt).toBeInstanceOf(Date);
		const template = publishedMain?.tracks.main.elements.find(
			(element) => element.type === "template-clip",
		);
		if (!template || template.type !== "template-clip")
			throw new Error("published template missing");
		expect(template.templateScene.createdAt).toBeInstanceOf(Date);
		expect(template.templateScene.updatedAt).toBeInstanceOf(Date);
		await editor.command.undo();
		expect(active.tracks.main.elements[0].params).toEqual({ content: "One" });
		await editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		const navigation = adapter.setCurrentScene("main");
		const rejected = update("Must not edit after navigation");
		await navigation;
		await expect(rejected).rejects.toThrow("scene changed before dispatch");
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		expect(editor.command.historyLength).toBe(0);
	} finally {
		unsubscribe();
		await f.dispose();
	}
});

test("mixed name and params updates preserve linked raw state and reject a late invalid name atomically", async () => {
	const f = await openCanonical();
	let active = scenePayload(f.document, "linked") as unknown as TScene;
	const adapter = createHeadlessProjectAdapter(f.session);
	const editor = Object.create(null) as EditorCore;
	Object.assign(editor, {
		project: {
			getActiveOrNull: () => ({ metadata: { id: f.document.projectId } }),
		},
		scenes: {
			getActiveSceneOrNull: () => active,
			getHeadlessAdapter: () => adapter,
		},
		selection: new SelectionManager(editor),
		command: new CommandManager(editor),
		timeline: new TimelineManager(editor),
	});
	const unsubscribe = adapter.subscribeScenePatches((patch) => {
		if (patch.kind !== "document") return;
		const current = patch.scenes?.find(
			(scene) => scene.id === (patch.currentSceneId ?? active.id),
		);
		if (current) active = current;
	});
	try {
		const before = await f.session.snapshot();
		const update = (name: string) =>
			editor.timeline.updateElements({
				updates: [
					{
						trackId: "source-main",
						elementId: "source-text",
						patch: { name, params: { content: "Changed", fontSize: 64 } },
					},
				],
			});
		await expect(update("")).rejects.toThrow();
		expect(await f.session.snapshot()).toEqual(before);
		expect(editor.command.historyLength).toBe(0);
		await update("Renamed source");
		const after = await f.session.snapshot();
		const expected = structuredClone(scenePayload(before, "linked"));
		expected.tracks.main.elements[0].name = "Renamed source";
		expected.tracks.main.elements[0].params = {
			content: "Changed",
			fontSize: 64,
		};
		expect(scenePayload(after, "linked")).toEqual(expected);
		expect(
			scenePayload(after, "main").tracks.main.elements[0].templateScene,
		).toEqual(expected);
		expect(after.revision.counter).toBe(before.revision.counter + 1);
		expect(editor.command.historyLength).toBe(1);
		await editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		await editor.command.redo();
		expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
	} finally {
		unsubscribe();
		await f.dispose();
	}
});

test("semantic resize derives canonical duration and restores linked scenes through one history", async () => {
	const f = await openCanonical();
	try {
		const before = await f.session.snapshot();
		const result = await f.session.executeEdit({
			kind: "timeline.resize",
			commandId: "resize-linked-source",
			expectedRevision: before.revision.counter,
			sceneId: "linked",
			payload: {
				payloadVersion: 1,
				elements: [{ trackId: "source-main", elementId: "source-text" }],
				side: "right",
				deltaTime: -60000,
			},
		});
		expect(result.status).toBe("applied");
		const after = await f.session.snapshot();
		const expected = structuredClone(scenePayload(before, "linked"));
		expected.tracks.main.elements[0].duration = 180000;
		expected.tracks.main.elements[0].trimEnd = 60000;
		expect(scenePayload(after, "linked")).toEqual(expected);
		expect(
			scenePayload(after, "main").tracks.main.elements[0].templateScene,
		).toEqual(expected);
		expect(after.revision.counter).toBe(before.revision.counter + 1);
		expect((await f.session.undoEdit()).status).toBe("applied");
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		expect((await f.session.redoEdit()).status).toBe("applied");
		expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
	} finally {
		await f.dispose();
	}
});

test("queued scalar bindings retain Agent receipts and cannot rebase across an unowned edit", async () => {
	const f = await openCanonical();
	let active = scenePayload(f.document, "linked") as unknown as TScene;
	const adapter = createHeadlessProjectAdapter(f.session);
	const editor = Object.create(null) as EditorCore;
	Object.assign(editor, {
		project: {
			getActiveOrNull: () => ({ metadata: { id: f.document.projectId } }),
		},
		getHeadlessSession: () => f.session,
		scenes: {
			getActiveSceneOrNull: () => active,
			getHeadlessAdapter: () => adapter,
		},
		selection: new SelectionManager(editor),
		command: new CommandManager(editor),
		timeline: new TimelineManager(editor),
	});
	const ctx = createToolContext(() => editor);
	const unsubscribe = adapter.subscribeScenePatches((patch) => {
		if (patch.kind !== "document") return;
		const current = patch.scenes?.find(
			(scene) => scene.id === (patch.currentSceneId ?? active.id),
		);
		if (current) active = current;
	});
	const update = (content: string) =>
		ctx.editor().timeline.updateElements({
			updates: [
				{
					trackId: "source-main",
					elementId: "source-text",
					patch: { params: { content } },
				},
			],
		});
	try {
		const owned = await withHeadlessCommandCapture(f.session, (origin) =>
			withToolCommandOrigin(origin, f.session, () => update("Owned")),
		);
		expect(owned.commits).toMatchObject([{ before: 0, after: 1 }]);
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const pending = withHeadlessCommandCapture(f.session, (origin) =>
			withToolCommandOrigin(origin, f.session, async () => {
				await gate;
				try {
					await update("Must reject");
					return "unexpected success";
				} catch (error) {
					return String(error);
				}
			}),
		);
		await adapter.updateSettings({ frameRateNumerator: 25 });
		release();
		const rejected = await pending;
		expect(rejected.value).toContain("Agent command binding no longer matches");
		expect(rejected.commits).toEqual([]);
		expect(active.tracks.main.elements[0].params).toEqual({ content: "Owned" });
		expect((await f.session.snapshot()).revision.counter).toBe(2);
	} finally {
		unsubscribe();
		await f.dispose();
	}
});
