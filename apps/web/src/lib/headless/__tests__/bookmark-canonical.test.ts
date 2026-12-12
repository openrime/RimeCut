import { expect, test } from "bun:test";
import { executeTimelineEditJson } from "rimecut-wasm";
import {
	createInMemoryEngine,
	type EditOutcome,
	type ProjectDocument,
	type ProjectPatch,
	type TimelineEditCommand,
} from "@rimecut/api/headless/host";
import type { EditorCore } from "@/core";
import { CommandManager } from "@/core/managers/commands";
import { createHeadlessProjectAdapter } from "@/core/managers/headless-project-adapter";
import { ScenesManager } from "@/core/managers/scenes-manager";
import { SelectionManager } from "@/core/managers/selection-manager";
import { TimelineManager } from "@/core/managers/timeline-manager";
import type { TScene } from "@/lib/timeline";
import type { MediaTime } from "@/lib/wasm";
import seed from "../../../../../../packages/api/__tests__/fixtures/timeline-edit-conformance.golden.json";

type Json = Record<string, unknown>;
type RawScene = Json & { id: string; bookmarks: Json[] };

function scene(document: ProjectDocument, id: string): RawScene {
	const payload = document.scenes.find((ref) => ref.sceneId === id)
		?.payload as Json;
	if (!payload) throw new Error(`Missing scene ${id}`);
	return (payload.scenePayload ?? payload) as RawScene;
}

function fixtureDocument(): ProjectDocument {
	const base = structuredClone(seed.seed) as unknown as ProjectDocument;
	const initial = structuredClone(scene(base, "scene-main"));
	const linked: RawScene = {
		...initial,
		id: "linked",
		name: "Linked source",
		isMain: false,
		order: 1,
		bookmarks: [
			{
				time: 8_008,
				note: "first",
				color: "#111",
				duration: 32_000,
				opaque: { keep: true },
			},
			{ time: 8_008, note: "duplicate" },
			{ time: 24_024, note: "last" },
		],
		sceneOpaque: { keep: true },
	};
	const main: RawScene = {
		...initial,
		id: "main",
		name: "Main",
		isMain: true,
		order: 0,
		bookmarks: [],
		tracks: {
			...(initial.tracks as object),
			main: {
				...((initial.tracks as Json).main as object),
				elements: [
					{
						id: "linked-template",
						type: "template-clip",
						name: "Linked",
						startTime: 0,
						duration: 240_000,
						trimStart: 0,
						trimEnd: 0,
						params: {},
						templateId: "linked",
						templateScene: structuredClone(linked),
						templateMeta: {
							name: "Linked source",
							thumbnail: "",
							editableTexts: [],
						},
						clipOpaque: { keep: true },
					},
				],
			},
		},
	};
	const ref = base.scenes[0];
	const scenes = [main, linked].map((value) => ({
		...ref,
		sceneId: value.id,
		payload: {
			sceneId: value.id,
			ownerFeatureId: "rimecut.timeline",
			payloadSchemaVersion: 1,
			payloadHash: value.id,
			wrapperOpaque: { keep: value.id },
			scenePayload: value,
		},
	}));
	return {
		...base,
		timeline: {
			...base.timeline,
			frameRateNumerator: 30_000,
			frameRateDenominator: 1_001,
		},
		scenes,
		currentSceneId: "linked",
		revision: { counter: 0, hash: "0".repeat(64) },
	};
}

async function openFixture(document = fixtureDocument()) {
	const session = await createInMemoryEngine({
		editExecutor: async (draft, command) =>
			JSON.parse(
				executeTimelineEditJson(JSON.stringify(draft), JSON.stringify(command)),
			) as EditOutcome,
	}).openSession({ document });
	const adapter = createHeadlessProjectAdapter(session);
	const editor = Object.create(null) as EditorCore;
	Object.assign(editor, {
		getHeadlessSession: () => session,
		project: {
			getActive: () => ({
				settings: { fps: { numerator: 30_000, denominator: 1_001 } },
			}),
			getActiveOrNull: () => ({
				settings: { fps: { numerator: 30_000, denominator: 1_001 } },
			}),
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
			(ref) =>
				structuredClone(scene(document, ref.sceneId)) as unknown as TScene,
		),
		currentSceneId: document.currentSceneId ?? undefined,
	});
	editor.scenes.attachHeadlessSession(adapter);
	const patches: ProjectPatch[] = [];
	const subscription = session.subscribe((event) => {
		if (event.type === "project-patched") patches.push(event.patch);
	});
	return {
		session,
		adapter,
		editor,
		patches,
		active: () => editor.scenes.getActiveScene(),
		dispose: async () => {
			editor.scenes.attachHeadlessSession(null);
			subscription.unsubscribe();
			await session.dispose();
		},
	};
}

const asTime = (time: number) => time as MediaTime;

test("WASM manager snaps fractional-FPS toggles canonically and updates/clears optional bookmark fields", async () => {
	const f = await openFixture();
	try {
		await f.editor.scenes.toggleBookmark({ time: asTime(2_002) });
		expect(f.active().bookmarks[0]).toEqual({ time: asTime(4_004) });
		const beforeUpdate = await f.session.snapshot();
		await f.editor.scenes.updateBookmark({
			time: asTime(8_008),
			updates: { note: "changed", color: "#abc", duration: asTime(48_000) },
		});
		const changed = await f.session.snapshot();
		expect(f.active().bookmarks[1]).toMatchObject({
			note: "changed",
			color: "#abc",
			duration: 48_000,
			opaque: { keep: true },
		});
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(beforeUpdate.scenes);
		await f.editor.command.redo();
		expect((await f.session.snapshot()).scenes).toEqual(changed.scenes);
		await f.editor.scenes.updateBookmark({
			time: asTime(8_008),
			updates: { note: undefined, color: undefined, duration: undefined },
		});
		expect<unknown>(f.active().bookmarks[1]).toEqual({
			time: asTime(8_008),
			opaque: { keep: true },
		});
		expect(f.editor.command.historyLength).toBe(3);
	} finally {
		await f.dispose();
	}
});

test("WASM bookmark edits preserve duplicates and stable order, remove all matches, and undo/redo as one unit", async () => {
	const duplicate = await openFixture();
	try {
		await duplicate.editor.scenes.toggleBookmark({ time: asTime(8_008) });
		expect(duplicate.active().bookmarks).toEqual([
			{ time: asTime(8_008), note: "duplicate" },
			{ time: asTime(24_024), note: "last" },
		]);
	} finally {
		await duplicate.dispose();
	}

	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		await f.editor.scenes.moveBookmark({
			fromTime: asTime(8_008),
			toTime: asTime(24_024),
		});
		const moved = await f.session.snapshot();
		expect(scene(moved, "linked").bookmarks).toEqual([
			{ time: 8_008, note: "duplicate" },
			{
				time: 24_024,
				note: "first",
				color: "#111",
				duration: 32_000,
				opaque: { keep: true },
			},
			{ time: 24_024, note: "last" },
		]);
		expect(f.editor.command.historyLength).toBe(1);
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		await f.editor.command.redo();
		expect((await f.session.snapshot()).scenes).toEqual(moved.scenes);
		await f.editor.scenes.removeBookmark({ time: asTime(24_024) });
		expect(f.active().bookmarks).toEqual([
			{ time: asTime(8_008), note: "duplicate" },
		]);
		await f.editor.scenes.toggleBookmark({ time: asTime(8_008) });
		expect(f.active().bookmarks).toEqual([]);
	} finally {
		await f.dispose();
	}
});

test("concurrent bookmark toggles cancel and queued FPS changes use session-authoritative settings", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		await Promise.all([
			f.editor.scenes.toggleBookmark({ time: asTime(40_000) }),
			f.editor.scenes.toggleBookmark({ time: asTime(40_000) }),
		]);
		const revision = (await f.session.snapshot()).revision.counter;
		await Promise.all([
			f.adapter.updateSettings({
				frameRateNumerator: 25,
				frameRateDenominator: 1,
			}),
			f.editor.scenes.toggleBookmark({ time: asTime(10_000) }),
		]);
		expect((await f.session.snapshot()).revision.counter).toBe(revision + 2);
		expect(
			f.active().bookmarks.find((bookmark) => bookmark.time === 9_600),
		).toEqual({ time: asTime(9_600) });
	} finally {
		await f.dispose();
	}
});

test("linked bookmark edits atomically update template source and late invalid batches do not mutate", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		await f.editor.scenes.updateBookmark({
			time: asTime(8_008),
			updates: { note: "linked edit" },
		});
		const after = await f.session.snapshot();
		const linked = scene(after, "linked");
		expect(linked.bookmarks[0]).toMatchObject({
			note: "linked edit",
			opaque: { keep: true },
		});
		const templateTracks = scene(after, "main").tracks as {
			main: { elements: Array<{ templateScene: Json }> };
		};
		expect(templateTracks.main.elements[0].templateScene).toMatchObject({
			bookmarks: linked.bookmarks,
		});
		expect(
			f.patches
				.at(-1)
				?.ops.map((op) => op.path)
				.sort(),
		).toEqual(["/scenes/0/payload", "/scenes/1/payload"]);
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		await f.editor.command.redo();
		expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
		const batchBefore = await f.session.snapshot();
		const eventCount = f.patches.length;
		const result = await f.session.executeEdit({
			kind: "timeline.batch",
			commandId: "bookmark-late-invalid",
			sceneId: "linked",
			expectedRevision: batchBefore.revision.counter,
			payload: {
				payloadVersion: 1,
				operations: [
					{
						kind: "timeline.edit-bookmark",
						payload: {
							payloadVersion: 1,
							action: "update",
							time: 8_008,
							updates: { note: "partial" },
						},
					},
					{
						kind: "timeline.edit-bookmark",
						payload: {
							payloadVersion: 1,
							action: "update",
							time: -1,
							updates: {},
						},
					},
				],
			},
		} as TimelineEditCommand);
		expect(result.status).toBe("failed");
		expect(await f.session.snapshot()).toEqual(batchBefore);
		expect(f.patches).toHaveLength(eventCount);
	} finally {
		await f.dispose();
	}
});

test("raw bookmark failures for missing targets and invalid rational FPS preserve the document", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		const missing = await f.session.executeEdit({
			kind: "timeline.edit-bookmark",
			commandId: "bookmark-missing-raw",
			sceneId: "linked",
			expectedRevision: before.revision.counter,
			payload: { payloadVersion: 1, action: "remove", time: 99_999 },
		} as TimelineEditCommand);
		expect(missing.status).toBe("failed");
		expect(await f.session.snapshot()).toEqual(before);
	} finally {
		await f.dispose();
	}

	const valid = fixtureDocument();
	const invalidDocument: ProjectDocument = {
		...valid,
		timeline: { ...valid.timeline, frameRateNumerator: 0 },
	};
	const invalid = await openFixture(invalidDocument);
	try {
		const before = await invalid.session.snapshot();
		const result = await invalid.session.executeEdit({
			kind: "timeline.edit-bookmark",
			commandId: "bookmark-invalid-fps",
			sceneId: "linked",
			expectedRevision: before.revision.counter,
			payload: {
				payloadVersion: 1,
				action: "toggle",
				time: 2_002,
				snapToFrame: true,
			},
		} as TimelineEditCommand);
		expect(result.status).toBe("failed");
		expect(await invalid.session.snapshot()).toEqual(before);
	} finally {
		await invalid.dispose();
	}
});

test("bookmark UI guards for missing remove/update/move are revision and history no-ops", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		await f.editor.scenes.removeBookmark({ time: asTime(99_999) });
		await f.editor.scenes.updateBookmark({
			time: asTime(99_999),
			updates: { note: "missing" },
		});
		await f.editor.scenes.moveBookmark({
			fromTime: asTime(99_999),
			toTime: asTime(100_000),
		});
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.editor.command.historyLength).toBe(0);
	} finally {
		await f.dispose();
	}
});

test("queued FPS updates cannot make UI skip an existing canonical bookmark target", async () => {
	const f = await openFixture();
	try {
		await f.editor.scenes.toggleBookmark({ time: asTime(2_002) });
		const settings = f.adapter.updateSettings({
			frameRateNumerator: 25,
			frameRateDenominator: 1,
		});
		await Promise.all([
			settings,
			f.editor.scenes.toggleBookmark({ time: asTime(10_000) }),
		]);
		await f.editor.scenes.updateBookmark({
			time: asTime(10_000),
			updates: { note: "Uses current Session FPS" },
		});
		expect(
			f.active().bookmarks.find((bookmark) => bookmark.time === 9_600),
		).toEqual({ time: asTime(9_600), note: "Uses current Session FPS" });
	} finally {
		await f.dispose();
	}
});
