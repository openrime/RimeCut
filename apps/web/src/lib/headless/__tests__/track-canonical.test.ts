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
import type { EditorSelectionSnapshot } from "@/lib/selection/editor-selection";
import type { TScene, TrackType } from "@/lib/timeline";
import seed from "../../../../../../packages/api/__tests__/fixtures/timeline-edit-conformance.golden.json";

type Json = Record<string, unknown>;
type Track = {
	id: string;
	type: string;
	name: string;
	elements: Json[];
	muted?: boolean;
	hidden?: boolean;
};
type Scene = Json & {
	id: string;
	name: string;
	isMain: boolean;
	order: number;
	tracks: { main: Track; overlay: Track[]; audio: Track[] };
};

function scene(document: ProjectDocument, id: string): Scene {
	const payload = document.scenes.find((ref) => ref.sceneId === id)
		?.payload as Json;
	if (!payload) throw new Error(`Missing scene ${id}`);
	return (payload.scenePayload ?? payload) as Scene;
}

function fixtureDocument(): ProjectDocument {
	const document = structuredClone(seed.seed) as unknown as ProjectDocument;
	const source = structuredClone(scene(document, "scene-main"));
	Object.assign(source, {
		id: "linked",
		name: "Linked source",
		isMain: false,
		order: 1,
		sceneOpaque: { keep: true },
	});
	source.tracks = {
		main: {
			id: "source-main",
			type: "video",
			name: "Main",
			elements: [],
			muted: false,
			hidden: false,
		},
		overlay: [
			{
				id: "filled",
				type: "text",
				name: "Filled",
				hidden: false,
				elements: [
					{
						id: "title",
						type: "text",
						name: "Title",
						startTime: 0,
						duration: 240000,
						trimStart: 0,
						trimEnd: 0,
						params: { content: "Keep", fontSize: 48 },
						elementOpaque: { keep: true },
					},
				],
			},
		],
		audio: [],
	};
	const main = structuredClone(source);
	Object.assign(main, { id: "main", name: "Main", isMain: true, order: 0 });
	main.tracks = {
		main: {
			id: "main-track",
			type: "video",
			name: "Main",
			muted: false,
			hidden: false,
			elements: [
				{
					id: "linked-template",
					type: "template-clip",
					name: "Linked",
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
					clipOpaque: { keep: true },
				},
			],
		},
		overlay: [],
		audio: [],
	};
	const ref = document.scenes[0];
	const scenes = [main, source].map((value) => ({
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
		...document,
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
			getActive: () => ({ metadata: { id: document.projectId } }),
			getActiveOrNull: () => ({ metadata: { id: document.projectId } }),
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

function allTracks(value: TScene) {
	return [...value.tracks.overlay, value.tracks.main, ...value.tracks.audio];
}

function selectionFor(trackId: string): EditorSelectionSnapshot {
	const removed = { trackId, elementId: "title" };
	const kept = { trackId: "source-main", elementId: "unrelated" };
	const key = {
		...removed,
		propertyPath: "opacity" as const,
		keyframeId: "removed-key",
	};
	return {
		selectedElements: [removed, kept],
		selectedKeyframes: [
			key,
			{ ...kept, propertyPath: "opacity", keyframeId: "kept-key" },
		],
		keyframeSelectionAnchor: key,
		selectedMaskPoints: { ...removed, maskId: "mask", pointIds: ["point"] },
		selectedTransition: { trackId, transitionId: "transition" },
	};
}

test("WASM manager creates all five stable empty tracks with canonical names, flags and placement without legacy reactors", async () => {
	const f = await openFixture();
	try {
		const names = {
			video: "Video track",
			text: "Text track",
			graphic: "Graphic track",
			effect: "Effect track",
			audio: "Audio track",
		};
		const ids = new Map<TrackType, string>();
		const idFor = (type: TrackType): string => {
			const id = ids.get(type);
			if (!id) throw new Error(`missing ${type} id`);
			return id;
		};
		for (const type of [
			"video",
			"text",
			"graphic",
			"effect",
			"audio",
		] as const) {
			const id = await f.editor.timeline.addTrack({ type });
			ids.set(type, id);
			expect(typeof id).toBe("string");
			expect(id.length).toBeGreaterThan(0);
			const published = allTracks(f.active()).find((track) => track.id === id);
			expect<unknown>(published).toEqual({
				id,
				type,
				name: names[type],
				elements: [],
				...(type === "audio" || type === "video" ? { muted: false } : {}),
				...(type !== "audio" ? { hidden: false } : {}),
			});
		}
		expect(new Set(ids.values()).size).toBe(5);
		expect(f.active().tracks.overlay.map((track) => track.id)).toEqual([
			idFor("effect"),
			"filled",
			idFor("video"),
			idFor("text"),
			idFor("graphic"),
		]);
		expect(f.active().tracks.audio.map((track) => track.id)).toEqual([
			idFor("audio"),
		]);
		const explicit = await f.editor.timeline.addTrack({
			type: "graphic",
			index: 1,
		});
		expect(f.active().tracks.overlay[1].id).toBe(explicit);
		expect(f.editor.command.historyLength).toBe(6);
		const after = await f.session.snapshot();
		await f.editor.command.undo();
		expect(allTracks(f.active()).some((track) => track.id === explicit)).toBe(
			false,
		);
		await f.editor.command.redo();
		expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
		const reopened = await openFixture(await f.session.snapshot());
		try {
			expect(allTracks(reopened.active()).map((track) => track.id)).toEqual(
				allTracks(f.active()).map((track) => track.id),
			);
		} finally {
			await reopened.dispose();
		}
	} finally {
		await f.dispose();
	}
});

test("populated track removal filters only its selection references and undo/redo restores complete before/after snapshots", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		const selected = selectionFor("filled");
		f.editor.selection.restoreSnapshot({ snapshot: selected });
		await f.editor.timeline.removeTrack({ trackId: "filled" });
		const after = await f.session.snapshot();
		const expected = {
			selectedElements: [selected.selectedElements[1]],
			selectedKeyframes: [selected.selectedKeyframes[1]],
			keyframeSelectionAnchor: null,
			selectedMaskPoints: null,
			selectedTransition: null,
		};
		expect(f.active().tracks.overlay).toEqual([]);
		expect(f.editor.selection.getSnapshot()).toEqual(expected);
		expect(f.editor.command.historyLength).toBe(1);
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		expect(f.editor.selection.getSnapshot()).toEqual(selected);
		await f.editor.command.redo();
		expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
		expect(f.editor.selection.getSnapshot()).toEqual(expected);
		await f.editor.command.undo();
		const unrelated = selectionFor("source-main");
		f.editor.selection.restoreSnapshot({ snapshot: unrelated });
		await f.editor.timeline.removeTrack({ trackId: "filled" });
		expect(f.editor.selection.getSnapshot()).toEqual(unrelated);
	} finally {
		await f.dispose();
	}
});

test("UI guards are revision/history no-ops, concurrent main-video toggles cancel, and queued settings use fresh dispatch state", async () => {
	const f = await openFixture();
	try {
		const audioId = await f.editor.timeline.addTrack({ type: "audio" });
		await f.editor.command.undo();
		const before = await f.session.snapshot();
		const history = f.editor.command.historyLength;
		await f.editor.timeline.removeTrack({ trackId: "source-main" });
		await f.editor.timeline.removeTrack({ trackId: "missing" });
		await f.editor.timeline.toggleTrackMute({ trackId: "filled" });
		await f.editor.timeline.toggleTrackVisibility({ trackId: "missing" });
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.editor.command.historyLength).toBe(history);
		expect(f.editor.command.canRedo()).toBe(true);
		await f.editor.command.redo();
		const audioBefore = await f.session.snapshot();
		await f.editor.timeline.toggleTrackVisibility({ trackId: audioId });
		expect(await f.session.snapshot()).toEqual(audioBefore);
		expect(f.editor.command.historyLength).toBe(1);
		for (const toggle of [
			() => f.editor.timeline.toggleTrackMute({ trackId: "source-main" }),
			() => f.editor.timeline.toggleTrackVisibility({ trackId: "source-main" }),
		]) {
			await Promise.all([toggle(), toggle()]);
		}
		expect(f.active().tracks.main).toMatchObject({
			muted: false,
			hidden: false,
		});
		const revision = (await f.session.snapshot()).revision.counter;
		await Promise.all([
			f.adapter.updateSettings({ frameRateNumerator: 25 }),
			f.editor.timeline.toggleTrackMute({ trackId: "source-main" }),
		]);
		expect((await f.session.snapshot()).revision.counter).toBe(revision + 2);
		expect(f.active().tracks.main).toMatchObject({
			muted: true,
			hidden: false,
		});
		expect(f.editor.command.historyLength).toBe(6);
	} finally {
		await f.dispose();
	}
});

test("linked-source track flags finalize both scenes atomically and a late invalid raw batch preserves the entire document", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		await f.editor.timeline.toggleTrackVisibility({ trackId: "filled" });
		const after = await f.session.snapshot();
		const linked = scene(after, "linked");
		expect(linked.tracks.overlay[0]).toMatchObject({
			id: "filled",
			hidden: true,
			elements: [
				{
					elementOpaque: { keep: true },
					params: { content: "Keep", fontSize: 48 },
				},
			],
		});
		expect(scene(after, "main").tracks.main.elements[0]).toMatchObject({
			clipOpaque: { keep: true },
			templateScene: linked,
		});
		expect(scene(after, "main").tracks.main.elements[0].templateScene).toEqual(
			linked,
		);
		expect(linked.sceneOpaque).toEqual({ keep: true });
		expect(
			after.scenes.map((ref) => (ref.payload as Json).wrapperOpaque),
		).toEqual([{ keep: "main" }, { keep: "linked" }]);
		expect(f.patches).toHaveLength(1);
		expect(f.patches[0].ops.map((op) => op.path).sort()).toEqual([
			"/scenes/0/payload",
			"/scenes/1/payload",
		]);
		expect(f.editor.command.historyLength).toBe(1);
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		await f.editor.command.redo();
		expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
		const batchBefore = await f.session.snapshot();
		const eventCount = f.patches.length;
		const result = await f.session.executeEdit({
			kind: "timeline.batch",
			commandId: "track-late-invalid",
			sceneId: "linked",
			expectedRevision: batchBefore.revision.counter,
			payload: {
				payloadVersion: 1,
				operations: [
					{
						kind: "timeline.set-track-state",
						payload: { payloadVersion: 1, trackId: "source-main", muted: true },
					},
					{
						kind: "timeline.set-track-state",
						payload: { payloadVersion: 1, trackId: "filled", muted: true },
					},
				],
			},
		} as TimelineEditCommand);
		expect(result.status).toBe("failed");
		expect(await f.session.snapshot()).toEqual(batchBefore);
		expect(f.patches).toHaveLength(eventCount);
		expect(f.editor.command.historyLength).toBe(1);
	} finally {
		await f.dispose();
	}
});
