import { expect, test } from "bun:test";
import { executeTimelineEditJson } from "rimecut-wasm";
import {
	createInMemoryEngine,
	type EditOutcome,
	type HeadlessSession,
	type ProjectDocument,
	type TimelineEditCommand,
} from "@rimecut/api/headless/host";
import type { EditorCore } from "@/core";
import { CommandManager } from "@/core/managers/commands";
import { createHeadlessProjectAdapter } from "@/core/managers/headless-project-adapter";
import { ScenesManager } from "@/core/managers/scenes-manager";
import { SelectionManager } from "@/core/managers/selection-manager";
import { TimelineManager } from "@/core/managers/timeline-manager";
import { registerDefaultEffects } from "@/lib/effects";
import type { Effect as ClipEffect } from "@/lib/effects/types";
import type { TScene } from "@/lib/timeline";
import seed from "../../../../../../packages/api/__tests__/fixtures/timeline-edit-conformance.golden.json";
import golden from "../../../../../../packages/api/__tests__/fixtures/timeline-scene.golden.json";

type Json = Record<string, unknown>;
type Effect = Json & {
	id: string;
	type: string;
	enabled: boolean;
	params: Json;
};
type SceneTrack = Json & { id: string; elements: Json[] };
type Scene = Json & {
	id: string;
	tracks: { main: SceneTrack; overlay: SceneTrack[]; audio: SceneTrack[] };
};

function scene(document: ProjectDocument, id = "linked"): Scene {
	const ref = document.scenes.find((entry) => entry.sceneId === id);
	if (!ref) throw new Error(`missing scene ${id}`);
	const payload = ref.payload as Json;
	return (payload.scenePayload ?? payload) as Scene;
}

function effects(value: Scene, elementId = "source-video"): Effect[] {
	for (const track of [
		value.tracks.main,
		...value.tracks.overlay,
		...value.tracks.audio,
	]) {
		const element = track.elements.find(
			(candidate) => candidate.id === elementId,
		);
		if (element) return (element.effects ?? []) as Effect[];
	}
	throw new Error(`missing ${elementId}`);
}

function documentFixture(): ProjectDocument {
	const base = structuredClone(seed.seed) as unknown as ProjectDocument;
	const linked = structuredClone(golden.scene) as unknown as Scene;
	linked.id = "linked";
	linked.name = "Linked";
	linked.isMain = false;
	linked.order = 1;
	linked.tracks.main = {
		id: "source-main",
		type: "video",
		name: "Main",
		hidden: false,
		muted: false,
		elements: [
			{
				id: "source-video",
				type: "video",
				name: "Source",
				mediaId: "source-media",
				startTime: 0,
				duration: 240000,
				trimStart: 0,
				trimEnd: 0,
				params: { opacity: 0.6 },
				effects: [
					{
						id: "legacy",
						type: "effect-brightness",
						enabled: true,
						params: { bright: 0.2 },
						opaque: { retained: true },
					},
				],
				animations: {
					"effects.legacy.bright": {
						keys: [{ id: "key", time: 0, value: 0.2 }],
					},
					opacity: { keys: [{ id: "opacity", time: 0, value: 0.6 }] },
				},
				elementOpaque: { retained: true },
			},
			{
				id: "gauge",
				type: "gauge",
				name: "Gauge",
				gaugeId: "speed",
				bindings: { value: "speed" },
				startTime: 0,
				duration: 240000,
				trimStart: 0,
				trimEnd: 0,
				params: {},
				effects: [],
				gaugeOpaque: { retained: true },
			},
			{
				id: "audio",
				type: "audio",
				name: "Audio",
				startTime: 0,
				duration: 240000,
				trimStart: 0,
				trimEnd: 0,
				params: {},
				effects: [],
			},
		],
	};
	const main = structuredClone(linked);
	main.id = "main";
	main.name = "Main";
	main.isMain = true;
	main.order = 0;
	main.tracks.main = {
		...main.tracks.main,
		id: "main-track",
		elements: [
			{
				id: "linked-template",
				type: "template-clip",
				name: "Linked",
				startTime: 0,
				duration: 240000,
				trimStart: 0,
				trimEnd: 0,
				params: {},
				templateId: "linked",
				templateScene: structuredClone(linked),
				templateOpaque: { retained: true },
			},
		],
	};
	return {
		...base,
		currentSceneId: "linked",
		revision: { counter: 0, hash: "0".repeat(64) },
		scenes: [main, linked].map((value) => ({
			...base.scenes[0],
			sceneId: value.id,
			payload: {
				sceneId: value.id,
				ownerFeatureId: "rimecut.timeline",
				payloadSchemaVersion: 1,
				payloadHash: value.id,
				wrapperOpaque: { retained: value.id },
				scenePayload: value,
			},
		})),
	};
}

async function openFixture() {
	const document = documentFixture();
	const commands: TimelineEditCommand[] = [];
	const outcomes: EditOutcome[] = [];
	const session = await createInMemoryEngine({
		editExecutor: async (draft, command) => {
			commands.push(structuredClone(command));
			const outcome = JSON.parse(
				executeTimelineEditJson(JSON.stringify(draft), JSON.stringify(command)),
			) as EditOutcome;
			outcomes.push(outcome);
			return outcome;
		},
	}).openSession({ document });
	const adapter = createHeadlessProjectAdapter(session);
	const editor = Object.create(null) as EditorCore;
	Object.assign(editor, {
		getHeadlessSession: () => session,
		project: {
			getActive: () => ({ metadata: { id: document.projectId } }),
			getActiveOrNull: () => ({ metadata: { id: document.projectId } }),
			setActiveProject: () => undefined,
		},
		save: { markDirty: () => undefined },
		media: { getAssets: () => [] },
	});
	Object.assign(editor, {
		scenes: new ScenesManager(editor),
		selection: new SelectionManager(editor),
		command: new CommandManager(editor),
		timeline: new TimelineManager(editor),
	});
	editor.scenes.initializeScenes({
		scenes: document.scenes.map(
			(entry) =>
				structuredClone(scene(document, entry.sceneId)) as unknown as TScene,
		),
		currentSceneId: "linked",
	});
	editor.scenes.attachHeadlessSession(adapter);
	return {
		editor,
		session,
		adapter,
		commands,
		outcomes,
		active: () =>
			structuredClone(editor.scenes.getActiveScene()) as unknown as Scene,
		dispose: async () => {
			editor.scenes.attachHeadlessSession(null);
			await session.dispose();
		},
	};
}

function edit(
	commandId: string,
	action: string,
	fields: Json = {},
): TimelineEditCommand {
	return {
		kind: "timeline.edit-effect",
		commandId,
		expectedRevision: 0,
		sceneId: "linked",
		payload: {
			payloadVersion: 1,
			elementId: "source-video",
			sourceTrackId: "source-main",
			action,
			...fields,
		},
	} as unknown as TimelineEditCommand;
}

async function apply(
	fixture: { session: HeadlessSession },
	command: TimelineEditCommand,
) {
	return fixture.session.executeEdit({
		...command,
		expectedRevision: fixture.session.describe().revision.counter,
	});
}

test("manager adds registered defaults, merges overrides, and preserves raw effect metadata through edits", async () => {
	registerDefaultEffects();
	const f = await openFixture();
	try {
		const id = await f.editor.timeline.addClipEffect({
			trackId: "source-main",
			elementId: "source-video",
			effectType: "effect-brightness",
			initialParams: { bright: 0.7 },
		});
		expect(id).not.toBe("");
		expect(effects(f.active()).at(-1)).toMatchObject({
			id,
			type: "effect-brightness",
			enabled: true,
			params: { bright: 0.7 },
		});
		await f.editor.timeline.updateClipEffectParams({
			trackId: "source-main",
			elementId: "source-video",
			effectId: "legacy",
			params: { bright: 0.4 },
		});
		expect(effects(f.active())[0]).toEqual({
			id: "legacy",
			type: "effect-brightness",
			enabled: true,
			params: { bright: 0.4 },
			opaque: { retained: true },
		});
		await f.editor.timeline.toggleClipEffect({
			trackId: "source-main",
			elementId: "source-video",
			effectId: "legacy",
		});
		expect(effects(f.active())[0]?.enabled).toBe(false);
		await f.editor.timeline.reorderClipEffects({
			trackId: "source-main",
			elementId: "source-video",
			fromIndex: 0,
			toIndex: 99,
		});
		expect(effects(f.active()).map((effect) => effect.id)).toEqual([
			id,
			"legacy",
		]);
		await f.editor.timeline.removeClipEffect({
			trackId: "source-main",
			elementId: "source-video",
			effectId: "legacy",
		});
		expect(effects(f.active()).map((effect) => effect.id)).toEqual([id]);
		expect(
			(f.active().tracks.main.elements[0].animations as Json)[
				"effects.legacy.bright"
			],
		).toBeDefined();
		expect(
			f.commands.every((command) => command.kind === "timeline.edit-effect"),
		).toBe(true);
	} finally {
		await f.dispose();
	}
});

test("WASM effect actions preserve linked scenes, gauge opaque data, history, and strict failures", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		const add = await apply(
			f,
			edit("add", "add", {
				effect: {
					id: "fx-a",
					type: "effect-brightness",
					enabled: true,
					params: { bright: 0.5 },
					extra: { retained: true },
				},
			}),
		);
		expect(add.status).toBe("applied");
		const afterAdd = await f.session.snapshot();
		expect(effects(scene(afterAdd)).at(-1)).toEqual({
			id: "fx-a",
			type: "effect-brightness",
			enabled: true,
			params: { bright: 0.5 },
			extra: { retained: true },
		});
		expect(
			scene(afterAdd, "main").tracks.main.elements[0].templateScene,
		).toEqual(scene(afterAdd));
		const gaugeAdd = await apply(f, {
			...edit("gauge", "add", {
				effect: {
					id: "gauge-fx",
					type: "effect-brightness",
					enabled: true,
					params: { bright: 0 },
				},
			}),
			payload: {
				payloadVersion: 1,
				elementId: "gauge",
				sourceTrackId: "source-main",
				action: "add",
				effect: {
					id: "gauge-fx",
					type: "effect-brightness",
					enabled: true,
					params: { bright: 0 },
				},
			},
		} as unknown as TimelineEditCommand);
		expect(gaugeAdd.status).toBe("applied");
		expect(
			(scene(await f.session.snapshot()).tracks.main.elements[1] as Json)
				.gaugeOpaque,
		).toEqual({ retained: true });
		const invalid = await apply(
			f,
			edit("bad-index", "reorder", { fromIndex: -1, toIndex: 0 }),
		);
		expect(invalid.status).toBe("failed");
		expect(await f.session.undoEdit()).toMatchObject({ status: "applied" });
		expect(await f.session.redoEdit()).toMatchObject({ status: "applied" });
		expect(before.currentSceneId).toBe("linked");
	} finally {
		await f.dispose();
	}
});

test("effect batches reject late invalid edits without partial mutation", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		const result = await f.session.executeEdit({
			kind: "timeline.batch",
			commandId: "late-invalid",
			sceneId: "linked",
			expectedRevision: 0,
			payload: {
				payloadVersion: 1,
				operations: [
					{
						kind: "timeline.edit-effect",
						payload: edit("batch-add", "add", {
							effect: {
								id: "batch-fx",
								type: "effect-brightness",
								enabled: true,
								params: { bright: 0 },
							},
						}).payload,
					},
					{
						kind: "timeline.edit-effect",
						payload: edit("batch-invalid", "params", {
							effectId: "missing",
							params: { bright: 0.2 },
						}).payload,
					},
				],
			},
		} as unknown as TimelineEditCommand);
		expect(result.status).toBe("failed");
		expect(await f.session.snapshot()).toEqual(before);
	} finally {
		await f.dispose();
	}
});

test("pure-effects preview commits one replace-list batch and preserves overlay on cancellation", async () => {
	const f = await openFixture();
	try {
		f.editor.timeline.previewElements({
			updates: [
				{
					trackId: "source-main",
					elementId: "source-video",
					updates: {
						effects: [
							{
								id: "preview",
								type: "effect-brightness",
								enabled: false,
								params: { bright: -0.2 },
								opaque: { retained: true },
							},
						],
					} as never,
				},
			],
		});
		expect<unknown>(f.editor.timeline.getPreviewElementPatches()).toEqual([
			{
				trackId: "source-main",
				elementId: "source-video",
				patch: {
					effects: [
						{
							id: "preview",
							type: "effect-brightness",
							enabled: false,
							params: { bright: -0.2 },
							opaque: { retained: true },
						},
					],
				},
			},
		]);
		expect(f.editor.timeline.getPreviewTracks()).toBe(
			f.editor.timeline.getPreviewTracks(),
		);
		await f.editor.timeline.commitPreview();
		expect(f.commands.at(-1)).toMatchObject({ kind: "timeline.batch" });
		const wire = f.commands.at(-1) as unknown as Json;
		expect(JSON.stringify(wire)).toContain("replace-list");
		expect(JSON.stringify(wire)).not.toContain("timeline.set-effect");
		await f.editor.command.undo();
		expect(effects(f.active())[0]?.id).toBe("legacy");
		await f.editor.command.redo();
		expect(effects(f.active())[0]?.id).toBe("preview");
	} finally {
		await f.dispose();
	}
});

test("missing, nonvisual, and unrecorded effect edits are no-ops without selection or redo corruption", async () => {
	const f = await openFixture();
	try {
		f.editor.selection.setSelectedElements({
			elements: [{ trackId: "source-main", elementId: "gauge" }],
		});
		const selected = f.editor.selection.getSnapshot();
		await f.editor.timeline.addClipEffect({
			trackId: "source-main",
			elementId: "missing",
			effectType: "effect-brightness",
		});
		await f.editor.timeline.addClipEffect({
			trackId: "source-main",
			elementId: "audio",
			effectType: "effect-brightness",
		});
		expect(f.editor.selection.getSnapshot()).toEqual(selected);
		await f.editor.timeline.toggleClipEffect({
			trackId: "source-main",
			elementId: "source-video",
			effectId: "legacy",
		});
		await f.editor.command.undo();
		expect(f.editor.command.canRedo()).toBe(true);
		await f.editor.timeline.updateClipEffectParams({
			trackId: "source-main",
			elementId: "source-video",
			effectId: "legacy",
			params: { bright: 0.1 },
			pushHistory: false,
		});
		expect(f.editor.command.historyLength).toBe(0);
		expect(effects(f.active())[0]?.params).toEqual({ bright: 0.1 });
		expect(f.editor.command.canRedo()).toBe(false);
	} finally {
		await f.dispose();
	}
});

test("pending effect commits retain overlay and do not absorb unrelated selection into undo", async () => {
	const f = await openFixture();
	const original = f.adapter.executeTimelineEdit.bind(f.adapter);
	let entered = () => {};
	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});
	let release = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	f.adapter.executeTimelineEdit = async (command, binding) => {
		entered();
		await gate;
		return original(command, binding);
	};
	try {
		f.editor.timeline.previewElements({
			updates: [
				{
					trackId: "source-main",
					elementId: "source-video",
					updates: {
						effects: [
							{
								id: "pending",
								type: "effect-brightness",
								enabled: true,
								params: { bright: 0.3 },
							},
						],
					} as never,
				},
			],
		});
		const pending = f.editor.timeline.commitPreview();
		await started;
		expect(f.editor.timeline.getPreviewElementPatches()).toHaveLength(1);
		const pendingElement =
			f.editor.timeline.getPreviewTracks()?.main.elements[0];
		if (!pendingElement || pendingElement.type !== "video")
			throw new Error("missing pending video preview");
		expect(pendingElement.effects).toEqual([
			{
				id: "pending",
				type: "effect-brightness",
				enabled: true,
				params: { bright: 0.3 },
			},
		]);
		expect(f.editor.timeline.getPreviewTracks()).toBe(
			f.editor.timeline.getPreviewTracks(),
		);
		f.editor.selection.setSelectedElements({
			elements: [{ trackId: "source-main", elementId: "gauge" }],
		});
		const selected = f.editor.selection.getSnapshot();
		release();
		await pending;
		expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
		await f.editor.command.undo();
		expect(f.editor.selection.getSnapshot()).toEqual(selected);
		await f.editor.command.redo();
		expect(f.editor.selection.getSnapshot()).toEqual(selected);
	} finally {
		release();
		await f.dispose();
	}
});

test("cancelled and rejected effect previews clear overlays without mutating the document", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		const preview = () =>
			f.editor.timeline.previewElements({
				updates: [
					{
						trackId: "source-main",
						elementId: "source-video",
						updates: { effects: [] },
					},
				],
			});
		preview();
		f.editor.timeline.discardPreview();
		expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
		preview();
		f.adapter.executeTimelineEdit = async () => {
			throw new Error("rejected effect preview");
		};
		await expect(f.editor.timeline.commitPreview()).rejects.toThrow(
			"rejected effect preview",
		);
		expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
		expect(await f.session.snapshot()).toEqual(before);
	} finally {
		await f.dispose();
	}
});

test("one effect revision publishes a complete source and linked document with a complete independent scene oracle", async () => {
	const f = await openFixture();
	const patches: unknown[] = [];
	const unsubscribe = f.adapter.subscribeScenePatches((patch) => {
		patches.push(patch);
	});
	try {
		const before = await f.session.snapshot();
		const expectedSource = structuredClone(scene(before));
		expectedSource.tracks.main.elements[0].effects = [
			{
				id: "legacy",
				type: "effect-brightness",
				enabled: true,
				params: { bright: 0.2 },
				opaque: { retained: true },
			},
			{
				id: "fixed",
				type: "effect-brightness",
				enabled: false,
				params: { bright: -0.5 },
				contributionOpaque: { preserved: [1, "two"] },
			},
		];
		const expectedMain = structuredClone(scene(before, "main"));
		expectedMain.tracks.main.elements[0].templateScene =
			structuredClone(expectedSource);
		expect(
			(
				await apply(
					f,
					edit("complete-oracle", "add", {
						effect: {
							id: "fixed",
							type: "effect-brightness",
							enabled: false,
							params: { bright: -0.5 },
							contributionOpaque: { preserved: [1, "two"] },
						},
					}),
				)
			).status,
		).toBe("applied");
		const after = await f.session.snapshot();
		expect(after.revision.counter).toBe(before.revision.counter + 1);
		expect(scene(after)).toEqual(expectedSource);
		expect(scene(after, "main")).toEqual(expectedMain);
		expect(patches).toHaveLength(1);
		expect(JSON.parse(JSON.stringify(patches[0]))).toEqual({
			kind: "document",
			scenes: [expectedMain, expectedSource],
		});
		await f.session.undoEdit();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		await f.session.redoEdit();
		expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
	} finally {
		unsubscribe();
		await f.dispose();
	}
});

test("duplicate effect IDs merge all matches, remove all, preserve channels, and obey source-track guards", async () => {
	const f = await openFixture();
	try {
		const updated = f.active();
		updated.tracks.main.elements[0].effects = [
			{
				id: "legacy",
				type: "effect-brightness",
				enabled: true,
				params: { bright: 0.2, retain: "yes" },
				metadata: "first",
			},
			{
				id: "legacy",
				type: "opaque-plugin",
				enabled: false,
				params: { gain: 2 },
				metadata: "second",
			},
		];
		updated.tracks.overlay.push({
			id: "other-track",
			type: "video",
			name: "Other",
			hidden: false,
			muted: false,
			elements: [structuredClone(updated.tracks.main.elements[0])],
		});
		await f.adapter.upsertScene(updated as unknown as TScene);
		const before = await f.session.snapshot();
		await apply(
			f,
			edit("merge-all", "params", {
				effectId: "legacy",
				params: { bright: 0.6 },
			}),
		);
		expect(effects(scene(await f.session.snapshot()))).toEqual([
			{
				id: "legacy",
				type: "effect-brightness",
				enabled: true,
				params: { bright: 0.6, retain: "yes" },
				metadata: "first",
			},
			{
				id: "legacy",
				type: "opaque-plugin",
				enabled: false,
				params: { gain: 2, bright: 0.6 },
				metadata: "second",
			},
		]);
		expect(scene(await f.session.snapshot()).tracks.overlay.at(-1)).toEqual(
			scene(before).tracks.overlay.at(-1),
		);
		await apply(
			f,
			edit("disable-all", "set-enabled", {
				effectId: "legacy",
				enabled: false,
			}),
		);
		expect(
			effects(scene(await f.session.snapshot())).map(
				(effect) => effect.enabled,
			),
		).toEqual([false, false]);
		await apply(f, edit("remove-all", "remove", { effectId: "legacy" }));
		const after = await f.session.snapshot();
		expect(scene(after).tracks.main.elements[0].effects).toEqual([]);
		expect(scene(after).tracks.main.elements[0].animations).toEqual(
			scene(before).tracks.main.elements[0].animations,
		);
		for (const fromIndex of [-1, 2, 0.5]) {
			expect(
				(
					await apply(
						f,
						edit(`invalid-${fromIndex}`, "reorder", { fromIndex, toIndex: 0 }),
					)
				).status,
			).toBe("failed");
			expect(await f.session.snapshot()).toEqual(after);
		}
	} finally {
		await f.dispose();
	}
});

test("registered host defaults are materialized and cancellation/rejection both notify", async () => {
	registerDefaultEffects();
	const f = await openFixture();
	let notifications = 0;
	const unsubscribe = f.editor.timeline.subscribe(() => {
		notifications += 1;
	});
	try {
		const id = await f.editor.timeline.addClipEffect({
			trackId: "source-main",
			elementId: "source-video",
			effectType: "effect-brightness",
		});
		expect(effects(f.active()).at(-1)).toEqual({
			id,
			type: "effect-brightness",
			enabled: true,
			params: { bright: 0 },
		});
		const preview = () =>
			f.editor.timeline.previewElements({
				updates: [
					{
						trackId: "source-main",
						elementId: "source-video",
						updates: { effects: [] },
					},
				],
			});
		preview();
		const beforeCancel = notifications;
		f.editor.timeline.discardPreview();
		expect(notifications).toBeGreaterThan(beforeCancel);
		preview();
		const beforeReject = notifications;
		f.adapter.executeTimelineEdit = async () => {
			throw new Error("effect rejection");
		};
		await expect(f.editor.timeline.commitPreview()).rejects.toThrow(
			"effect rejection",
		);
		expect(notifications).toBeGreaterThan(beforeReject);
		expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
	} finally {
		unsubscribe();
		await f.dispose();
	}
});

test("same-ID effects preview changes only the originating track and commits one qualified operation", async () => {
	const f = await openFixture();
	try {
		const source = f.active();
		const otherElement = {
			...structuredClone(source.tracks.main.elements[0]),
			name: "Independent duplicate",
			params: { opacity: 0.9 },
			effects: [
				{
					id: "other-fx",
					type: "effect-brightness",
					enabled: false,
					params: { bright: -0.8 },
				},
			],
			otherOpaque: { retain: [1, 2] },
		};
		const otherTrack = {
			id: "duplicate-track",
			type: "video",
			name: "Duplicate",
			hidden: false,
			muted: false,
			trackOpaque: { retain: true },
			elements: [otherElement],
		};
		source.tracks.overlay.push(otherTrack);
		await f.adapter.upsertScene(source as unknown as TScene);
		const replacement = [
			{
				id: "qualified",
				type: "effect-brightness",
				enabled: true,
				params: { bright: 0.4 },
			},
		];
		f.editor.timeline.previewElements({
			updates: [
				{
					trackId: "source-main",
					elementId: "source-video",
					updates: { effects: replacement },
				},
			],
		});
		const preview = f.editor.timeline.getPreviewTracks();
		expect<unknown>(preview?.main.elements[0]).toEqual({
			...source.tracks.main.elements[0],
			effects: replacement,
		});
		expect<unknown>(preview?.overlay.at(-1)).toEqual(otherTrack);
		await f.editor.timeline.commitPreview();
		expect(f.commands.at(-1)).toMatchObject({
			kind: "timeline.batch",
			payload: {
				operations: [
					{
						kind: "timeline.edit-effect",
						payload: {
							payloadVersion: 1,
							sourceTrackId: "source-main",
							elementId: "source-video",
							action: "replace-list",
							effects: replacement,
						},
					},
				],
			},
		});
		const wire = f.commands.at(-1);
		if (!wire || wire.kind !== "timeline.batch")
			throw new Error("missing qualified effects batch");
		expect(wire.payload.operations).toHaveLength(1);
		const after = scene(await f.session.snapshot());
		expect(after.tracks.main.elements[0]).toEqual({
			...source.tracks.main.elements[0],
			effects: replacement,
		});
		expect(after.tracks.overlay.at(-1)).toEqual(otherTrack);
	} finally {
		await f.dispose();
	}
});

test("same-ID effect overlays remain distinct across an in-flight preview commit", async () => {
	const f = await openFixture();
	const original = f.adapter.executeTimelineEdit.bind(f.adapter);
	let entered = () => {};
	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});
	let release = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let committing: Promise<void> | undefined;
	try {
		const source = f.active();
		const otherTrack = {
			id: "duplicate-track",
			type: "video",
			name: "Duplicate",
			hidden: false,
			muted: false,
			elements: [
				{
					...structuredClone(source.tracks.main.elements[0]),
					name: "Independent duplicate",
					otherOpaque: { retain: true },
				},
			],
		};
		source.tracks.overlay.push(otherTrack);
		await f.adapter.upsertScene(source as unknown as TScene);
		f.adapter.executeTimelineEdit = async (command, binding) => {
			entered();
			await gate;
			return original(command, binding);
		};
		const first = [
			{
				id: "first",
				type: "effect-brightness",
				enabled: true,
				params: { bright: 0.1 },
			},
		];
		const second = [
			{
				id: "second",
				type: "effect-brightness",
				enabled: false,
				params: { bright: -0.2 },
			},
		];
		f.editor.timeline.previewElements({
			updates: [
				{
					trackId: "source-main",
					elementId: "source-video",
					updates: { effects: first },
				},
			],
		});
		const pending = f.editor.timeline.commitPreview();
		committing = pending;
		await started;
		f.editor.timeline.previewElements({
			updates: [
				{
					trackId: "duplicate-track",
					elementId: "source-video",
					updates: { effects: second },
				},
			],
		});
		expect<unknown>(
			f.editor.timeline.getPreviewTracks()?.main.elements[0],
		).toEqual({ ...source.tracks.main.elements[0], effects: first });
		expect<unknown>(
			f.editor.timeline.getPreviewTracks()?.overlay.at(-1),
		).toEqual({
			...otherTrack,
			elements: [{ ...otherTrack.elements[0], effects: second }],
		});
		expect(f.editor.timeline.getPreviewTracks()).toBe(
			f.editor.timeline.getPreviewTracks(),
		);
		release();
		await pending;
		expect(f.editor.timeline.getPreviewElementPatches()).toEqual([
			{
				trackId: "duplicate-track",
				elementId: "source-video",
				patch: { effects: second },
			},
		]);
		expect<unknown>(
			f.editor.timeline.getPreviewTracks()?.overlay.at(-1),
		).toEqual({
			...otherTrack,
			elements: [{ ...otherTrack.elements[0], effects: second }],
		});
		await f.editor.timeline.commitPreview();
		expect(scene(await f.session.snapshot()).tracks.main.elements[0]).toEqual({
			...source.tracks.main.elements[0],
			effects: first,
		});
		expect(scene(await f.session.snapshot()).tracks.overlay.at(-1)).toEqual({
			...otherTrack,
			elements: [{ ...otherTrack.elements[0], effects: second }],
		});
	} finally {
		release();
		if (committing) await committing.catch(() => undefined);
		await f.dispose();
	}
});

test("live and pending qualified effects cannot leak into a different scene with identical target IDs", async () => {
	for (const pendingCommit of [false, true]) {
		const f = await openFixture();
		const originalGetActive = f.editor.scenes.getActiveScene;
		const originalGetActiveOrNull = f.editor.scenes.getActiveSceneOrNull;
		const originalExecute = f.adapter.executeTimelineEdit.bind(f.adapter);
		let entered = () => {};
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let committing: Promise<void> | undefined;
		try {
			const source = f.active();
			const other = structuredClone(source);
			other.id = "different-scene";
			other.name = "Independent scene with identical IDs";
			other.tracks.main.elements[0] = {
				...other.tracks.main.elements[0],
				name: "Other video",
				effects: [
					{
						id: "other",
						type: "effect-brightness",
						enabled: false,
						params: { bright: -0.7 },
					},
				],
				sceneOpaque: { retained: true },
			};
			const before = await f.session.snapshot();
			const historyBefore = f.editor.command.historyLength;
			const commandsBefore = f.commands.length;
			f.editor.timeline.previewElements({
				updates: [
					{
						trackId: "source-main",
						elementId: "source-video",
						updates: {
							effects: [
								{
									id: "stale",
									type: "effect-brightness",
									enabled: true,
									params: { bright: 0.8 },
								},
							],
						},
					},
				],
			});
			if (pendingCommit) {
				f.adapter.executeTimelineEdit = async (command, binding) => {
					entered();
					await gate;
					return originalExecute(command, binding);
				};
				committing = f.editor.timeline.commitPreview();
				await started;
			}
			f.editor.scenes.getActiveScene = () => other as unknown as TScene;
			f.editor.scenes.getActiveSceneOrNull = () => other as unknown as TScene;
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
			expect<unknown>(f.editor.timeline.getPreviewTracks()).toEqual(
				other.tracks,
			);
			if (committing) {
				release();
				await committing.catch(() => undefined);
			} else {
				await f.editor.timeline.commitPreview();
			}
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
			expect<unknown>(f.editor.timeline.getPreviewTracks()).toEqual(
				other.tracks,
			);
			expect(await f.session.snapshot()).toEqual(before);
			expect(f.editor.command.historyLength).toBe(historyBefore);
			expect(f.commands).toHaveLength(commandsBefore);
		} finally {
			release();
			if (committing) await committing.catch(() => undefined);
			f.editor.scenes.getActiveScene = originalGetActive;
			f.editor.scenes.getActiveSceneOrNull = originalGetActiveOrNull;
			await f.dispose();
		}
	}
});

test("live and pending qualified effects cannot survive detach and replacement adapter identity", async () => {
	for (const pendingCommit of [false, true]) {
		const f = await openFixture();
		const originalExecute = f.adapter.executeTimelineEdit.bind(f.adapter);
		let entered = () => {};
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let committing: Promise<void> | undefined;
		try {
			const source = f.active();
			const before = await f.session.snapshot();
			const historyBefore = f.editor.command.historyLength;
			const commandsBefore = f.commands.length;
			f.editor.timeline.previewElements({
				updates: [
					{
						trackId: "source-main",
						elementId: "source-video",
						updates: {
							effects: [
								{
									id: "stale-adapter",
									type: "effect-brightness",
									enabled: true,
									params: { bright: 0.9 },
								},
							],
						},
					},
				],
			});
			if (pendingCommit) {
				f.adapter.executeTimelineEdit = async (command, binding) => {
					entered();
					await gate;
					return originalExecute(command, binding);
				};
				committing = f.editor.timeline.commitPreview();
				await started;
			}
			f.editor.scenes.attachHeadlessSession(null);
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
			expect<unknown>(f.editor.timeline.getPreviewTracks()).toEqual(
				source.tracks,
			);
			const replacement = createHeadlessProjectAdapter(f.session);
			expect(replacement).not.toBe(f.adapter);
			f.editor.scenes.attachHeadlessSession(replacement);
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
			expect<unknown>(f.editor.timeline.getPreviewTracks()).toEqual(
				source.tracks,
			);
			if (committing) {
				release();
				await committing.catch(() => undefined);
			} else {
				await f.editor.timeline.commitPreview();
			}
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
			expect<unknown>(f.editor.timeline.getPreviewTracks()).toEqual(
				source.tracks,
			);
			expect(await f.session.snapshot()).toEqual(before);
			expect(f.editor.command.historyLength).toBe(historyBefore);
			expect(f.commands).toHaveLength(commandsBefore);
		} finally {
			release();
			if (committing) await committing.catch(() => undefined);
			await f.dispose();
		}
	}
});

test("mixed parameter and effect previews settle as one canonical history and restore both together", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		const replacement = [
			{
				id: "mixed-effect",
				type: "effect-brightness",
				enabled: true,
				params: { bright: 0.4 },
			},
		];
		f.editor.timeline.previewElements({
			updates: [
				{
					trackId: "source-main",
					elementId: "source-video",
					updates: { params: { opacity: 0.3 }, effects: replacement },
				},
			],
		});
		await f.editor.timeline.commitPreview();
		const after = await f.session.snapshot();
		expect(after.revision.counter).toBe(before.revision.counter + 1);
		expect(f.commands).toHaveLength(1);
		expect(f.editor.command.historyLength).toBe(1);
		expect(scene(after).tracks.main.elements[0]).toMatchObject({
			params: { opacity: 0.3 },
			effects: replacement,
			elementOpaque: { retained: true },
		});
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		await f.editor.command.redo();
		expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
	} finally {
		await f.dispose();
	}
});

test("separate parameter and effect preview entries publish one atomic commit", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		f.editor.timeline.previewElements({
			updates: [
				{
					trackId: "source-main",
					elementId: "source-video",
					updates: {
						effects: [
							{
								id: "separate-effect",
								type: "effect-brightness",
								enabled: true,
								params: { bright: 0.4 },
							},
						],
					},
				},
				{
					trackId: "source-main",
					elementId: "gauge",
					updates: { params: { opacity: 0.2 } },
				},
			],
		});
		await f.editor.timeline.commitPreview();
		const after = await f.session.snapshot();
		expect(after.revision.counter).toBe(before.revision.counter + 1);
		expect(f.commands).toHaveLength(1);
		expect(f.editor.command.historyLength).toBe(1);
		expect(effects(scene(after))[0]?.id).toBe("separate-effect");
		expect(
			scene(after).tracks.main.elements.find(
				(element) => element.id === "gauge",
			)?.params,
		).toEqual({ opacity: 0.2 });
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
	} finally {
		await f.dispose();
	}
});

test("a late invalid preview parameter cannot leave an effect commit or history behind", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		const selected = f.editor.selection.getSnapshot();
		f.editor.timeline.previewElements({
			updates: [
				{
					trackId: "source-main",
					elementId: "gauge",
					updates: { params: { opacity: Number.NaN } },
				},
				{
					trackId: "source-main",
					elementId: "source-video",
					updates: {
						effects: [
							{
								id: "atomic-effect",
								type: "effect-brightness",
								enabled: true,
								params: { bright: 0.4 },
							},
						],
					},
				},
			],
		});
		await expect(f.editor.timeline.commitPreview()).rejects.toThrow();
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.editor.command.historyLength).toBe(0);
		expect(f.editor.selection.getSnapshot()).toEqual(selected);
	} finally {
		await f.dispose();
	}
});

test("mixed effect preview keeps its originating track when another track reuses the element ID", async () => {
	const f = await openFixture();
	try {
		const source = f.active();
		const other = {
			id: "mixed-duplicate-track",
			name: "Other",
			type: "video",
			hidden: false,
			muted: false,
			elements: [structuredClone(source.tracks.main.elements[0])],
		};
		source.tracks.overlay.push(other);
		await f.adapter.upsertScene(source as unknown as TScene);
		const before = await f.session.snapshot();
		f.editor.timeline.previewElements({
			updates: [
				{
					trackId: "source-main",
					elementId: "source-video",
					updates: {
						params: { opacity: 0.3 },
						effects: [
							{
								id: "qualified-mixed",
								type: "effect-brightness",
								enabled: true,
								params: { bright: 0.4 },
							},
						],
					},
				},
			],
		});
		expect<unknown>(
			f.editor.timeline.getPreviewTracks()?.overlay.at(-1),
		).toEqual(other);
		await f.editor.timeline.commitPreview();
		const after = await f.session.snapshot();
		expect(scene(after).tracks.overlay.at(-1)).toEqual(other);
		expect(scene(after).tracks.main.elements[0].params).toEqual({
			opacity: 0.3,
		});
		expect(effects(scene(after))[0]?.id).toBe("qualified-mixed");
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
	} finally {
		await f.dispose();
	}
});

test("pending mixed effect previews cannot leak across scene or adapter replacement", async () => {
	for (const replacement of ["scene", "adapter"] as const) {
		const f = await openFixture();
		const original = f.adapter.executeTimelineEdit.bind(f.adapter);
		let entered = () => {},
			release = () => {};
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let pending: Promise<void> | undefined;
		try {
			const before = await f.session.snapshot();
			f.editor.timeline.previewElements({
				updates: [
					{
						trackId: "source-main",
						elementId: "source-video",
						updates: {
							params: { opacity: 0.3 },
							effects: [
								{
									id: "stale-mixed",
									type: "effect-brightness",
									enabled: true,
									params: { bright: 0.4 },
								},
							],
						},
					},
				],
			});
			f.adapter.executeTimelineEdit = async (command, binding) => {
				entered();
				await gate;
				return original(command, binding);
			};
			pending = f.editor.timeline.commitPreview();
			await started;
			if (replacement === "scene") {
				const other = f.active();
				other.id = "other-mixed-scene";
				f.editor.scenes.getActiveScene = () => other as unknown as TScene;
				f.editor.scenes.getActiveSceneOrNull = () => other as unknown as TScene;
			} else f.editor.scenes.attachHeadlessSession(null);
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
			release();
			await pending.catch(() => undefined);
			expect(await f.session.snapshot()).toEqual(before);
			expect(f.editor.command.historyLength).toBe(0);
		} finally {
			release();
			await pending?.catch(() => undefined);
			await f.dispose();
		}
	}
});

test("a newer parameter preview wins after a qualified mixed preview", async () => {
	const f = await openFixture();
	try {
		f.editor.timeline.previewElements({
			updates: [
				{
					trackId: "source-main",
					elementId: "source-video",
					updates: {
						params: { opacity: 0.3 },
						effects: [
							{
								id: "precedence-effect",
								type: "effect-brightness",
								enabled: true,
								params: { bright: 0.4 },
							},
						],
					},
				},
			],
		});
		f.editor.timeline.previewElements({
			updates: [
				{
					trackId: "source-main",
					elementId: "source-video",
					updates: { params: { opacity: 0.8 } },
				},
			],
		});
		expect(
			f.editor.timeline.getPreviewTracks()?.main.elements[0].params.opacity,
		).toBe(0.8);
		await f.editor.timeline.commitPreview();
		expect(
			scene(await f.session.snapshot()).tracks.main.elements[0].params,
		).toEqual({ opacity: 0.8 });
		expect(effects(scene(await f.session.snapshot()))[0]?.id).toBe(
			"precedence-effect",
		);
		expect(f.editor.command.historyLength).toBe(1);
	} finally {
		await f.dispose();
	}
});

test("a newer parameter gesture remains visible while an earlier mixed preview is pending", async () => {
	const f = await openFixture();
	const original = f.adapter.executeTimelineEdit.bind(f.adapter);
	let entered = () => {},
		release = () => {};
	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let pending: Promise<void> | undefined;
	try {
		f.editor.timeline.previewElements({
			updates: [
				{
					trackId: "source-main",
					elementId: "source-video",
					updates: {
						params: { opacity: 0.3 },
						effects: [
							{
								id: "pending-mixed",
								type: "effect-brightness",
								enabled: true,
								params: { bright: 0.4 },
							},
						],
					},
				},
			],
		});
		f.adapter.executeTimelineEdit = async (command, binding) => {
			entered();
			await gate;
			return original(command, binding);
		};
		pending = f.editor.timeline.commitPreview();
		await started;
		f.editor.timeline.previewElements({
			updates: [
				{
					trackId: "source-main",
					elementId: "source-video",
					updates: { params: { opacity: 0.8 } },
				},
			],
		});
		const preview = f.editor.timeline.getPreviewTracks()?.main.elements[0];
		expect(preview?.params.opacity).toBe(0.8);
		if (preview?.type !== "video") throw new Error("video preview missing");
		expect(preview.effects?.[0]?.id).toBe("pending-mixed");
		release();
		await pending;
		expect(
			f.editor.timeline.getPreviewTracks()?.main.elements[0].params.opacity,
		).toBe(0.8);
		await f.editor.timeline.commitPreview();
		expect(
			scene(await f.session.snapshot()).tracks.main.elements[0].params,
		).toEqual({ opacity: 0.8 });
		expect(f.editor.command.historyLength).toBe(2);
		await f.editor.command.undo();
		expect(
			scene(await f.session.snapshot()).tracks.main.elements[0].params,
		).toEqual({ opacity: 0.3 });
	} finally {
		release();
		await pending?.catch(() => undefined);
		await f.dispose();
	}
});

test("two pending same-target previews compose fields until both native batches settle", async () => {
	const f = await openFixture();
	const original = f.adapter.executeTimelineEdit.bind(f.adapter);
	let entered = () => {},
		release = () => {};
	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let first: Promise<void> | undefined, second: Promise<void> | undefined;
	try {
		const before = await f.session.snapshot();
		f.editor.timeline.previewElements({
			updates: [
				{
					trackId: "source-main",
					elementId: "source-video",
					updates: {
						params: { opacity: 0.3 },
						effects: [
							{
								id: "two-pending",
								type: "effect-brightness",
								enabled: true,
								params: { bright: 0.4 },
							},
						],
					},
				},
			],
		});
		f.adapter.executeTimelineEdit = async (command, binding) => {
			entered();
			await gate;
			return original(command, binding);
		};
		first = f.editor.timeline.commitPreview();
		await started;
		f.editor.timeline.previewElements({
			updates: [
				{
					trackId: "source-main",
					elementId: "source-video",
					updates: { params: { opacity: 0.8 } },
				},
			],
		});
		second = f.editor.timeline.commitPreview();
		const patch = f.editor.timeline
			.getPreviewElementPatches()
			.find(
				(entry) =>
					entry.trackId === "source-main" && entry.elementId === "source-video",
			);
		expect(patch?.patch).toMatchObject({
			params: { opacity: 0.8 },
			effects: [{ id: "two-pending" }],
		});
		expect(await f.session.snapshot()).toEqual(before);
		release();
		await first;
		await second;
		expect(
			scene(await f.session.snapshot()).tracks.main.elements[0].params,
		).toEqual({ opacity: 0.8 });
		expect(effects(scene(await f.session.snapshot()))[0]?.id).toBe(
			"two-pending",
		);
	} finally {
		release();
		await first?.catch(() => undefined);
		await second?.catch(() => undefined);
		await f.dispose();
	}
});

test("removing a LUT clears uncommitted effect preview overlays and blocks late preview resurrection while preserving sibling mask previews", async () => {
	const f = await openFixture();
	try {
		const lutId = await f.editor.timeline.addClipEffect({
			trackId: "source-main",
			elementId: "source-video",
			effectType: "effect-lut",
			initialParams: {
				lutFile: "/effects/luts/Apple/Apple Intense.png",
				lutFormat: "png-2d",
				intensity: 1,
			},
		});
		expect(lutId).not.toBe("");
		const currentEffects = effects(scene(await f.session.snapshot()));
		expect(currentEffects.some((effect) => effect.id === lutId)).toBe(true);

		// Simulate editing LUT intensity on macOS WKWebView (where clicking the
		// Remove button does not blur a focused input) alongside an active mask preview.
		const previewEffects: ClipEffect[] = [
			{
				id: "legacy",
				type: "effect-brightness",
				enabled: true,
				params: { bright: 0.2 },
			},
			{
				id: lutId,
				type: "effect-lut",
				enabled: true,
				params: {
					lutFile: "/effects/luts/Apple/Apple Intense.png",
					lutFormat: "png-2d",
					intensity: 0.45,
				},
			},
		];
		const siblingMasks = [
			{
				id: "mask-keep",
				type: "rectangle" as const,
				params: {
					centerX: 0,
					centerY: 0,
					width: 0.5,
					height: 0.5,
					rotation: 0,
					scale: 1,
					feather: 0,
					inverted: false,
					strokeWidth: 0,
					strokeColor: "#ffffff",
					strokeAlign: "center" as const,
				},
			},
		];
		f.editor.timeline.previewElements({
			updates: [
				{
					trackId: "source-main",
					elementId: "source-video",
					updates: {
						effects: previewEffects,
						masks: siblingMasks,
					},
				},
			],
		});

		await f.editor.timeline.removeClipEffect({
			trackId: "source-main",
			elementId: "source-video",
			effectId: lutId,
		});

		const previewVideo = f.editor.timeline.getPreviewTracks()?.main.elements[0];
		if (previewVideo?.type !== "video")
			throw new Error("expected preview video element");
		expect(
			previewVideo.effects?.some((effect) => effect.id === lutId) ?? false,
		).toBe(false);
		expect(previewVideo.masks).toEqual(siblingMasks);

		const patchesAfterRemove = f.editor.timeline
			.getPreviewElementPatches()
			.find(
				(entry) =>
					entry.trackId === "source-main" && entry.elementId === "source-video",
			);
		expect(patchesAfterRemove && "effects" in patchesAfterRemove.patch).toBe(
			false,
		);
		expect(patchesAfterRemove?.patch).toMatchObject({ masks: siblingMasks });

		// A deferred slider/input commit arriving after deletion must not resurrect the LUT.
		await f.editor.timeline.commitPreview();
		const finalSnapshot = await f.session.snapshot();
		expect(
			effects(scene(finalSnapshot)).some((effect) => effect.id === lutId),
		).toBe(false);
		expect(
			(
				f.editor.timeline.getPreviewTracks()?.main.elements[0] as
					| { effects?: Array<{ id: string }> }
					| undefined
			)?.effects?.some((effect) => effect.id === lutId) ?? false,
		).toBe(false);
	} finally {
		await f.dispose();
	}
});

test("committing element parameters clears stale uncommitted parameter previews without dropping active effect previews", async () => {
	const f = await openFixture();
	try {
		const previewEffects: ClipEffect[] = [
			{
				id: "retained-effect-preview",
				type: "effect-brightness",
				enabled: true,
				params: { bright: 0.35 },
			},
		];
		f.editor.timeline.previewElements({
			updates: [
				{
					trackId: "source-main",
					elementId: "source-video",
					updates: {
						params: { opacity: 0.15 },
						effects: previewEffects,
					},
				},
			],
		});

		await f.editor.timeline.updateElements({
			updates: [
				{
					trackId: "source-main",
					elementId: "source-video",
					patch: { params: { opacity: 0.9 } },
				},
			],
		});

		const previewVideo = f.editor.timeline.getPreviewTracks()?.main.elements[0];
		expect(previewVideo?.params.opacity).toBe(0.9);
		if (previewVideo?.type !== "video")
			throw new Error("expected preview video element");
		expect(previewVideo.effects).toEqual(previewEffects);
		const workerPatch = f.editor.timeline
			.getPreviewElementPatches()
			.find(
				(entry) =>
					entry.trackId === "source-main" && entry.elementId === "source-video",
			);
		expect(workerPatch && "params" in workerPatch.patch).toBe(false);
		expect(workerPatch?.patch).toMatchObject({ effects: previewEffects });
	} finally {
		await f.dispose();
	}
});
