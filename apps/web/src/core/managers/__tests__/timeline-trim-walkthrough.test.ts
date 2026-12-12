/**
 * HeadlessProjectAdapter settled trim publication: one Session command,
 * real patch and history payloads. Preview interactions are separate.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
	parseTimelineEditCommand,
	type HeadlessEngine,
	type HeadlessSession,
	type ProjectDocument,
	type TimelineEditCommand,
	type TimelineEditResult,
} from "@rimecut/api/headless";
import {
	createInMemoryEngine,
	trimScenePayload,
} from "@rimecut/api/headless/host";
import {
	createHeadlessProjectAdapter,
	type HeadlessProjectAdapter,
} from "../headless-project-adapter";
import type { EditorCore } from "../../index";
import { TimelineManager } from "../timeline-manager";
import { CommandManager } from "../commands";
import { SelectionManager } from "../selection-manager";
import type { TScene } from "@/lib/timeline";
import {
	appendTrackingHistory,
	snapshotTrackingHistory,
	removeElementTrackingHistory,
} from "@/lib/tracking/tracking-history";
import { useTrackingStore } from "@/lib/tracking/tracking-store";

const HASH64 = "0".repeat(64);

function scenePayload(): Record<string, unknown> {
	return {
		id: "scene-main",
		name: "main",
		isMain: true,
		order: 0,
		tracks: {
			overlay: [
				{
					type: "video",
					id: "overlay-1",
					name: "Video 1",
					hidden: false,
					elements: [],
				},
			],
			main: {
				type: "video",
				id: "main",
				name: "Main",
				hidden: false,
				elements: [
					{
						type: "video",
						id: "el-1",
						name: "clip",
						startTime: 0,
						duration: 240_000,
						trimStart: 0,
						trimEnd: 0,
						params: {},
						mediaId: "m1",
						sourceDuration: 2_400_000,
					},
				],
			},
			audio: [],
		},
		bookmarks: [],
		createdAt: "2026-10-13T00:00:00.000Z",
		updatedAt: "2026-10-13T00:00:00.000Z",
	};
}

function seedDocument(): ProjectDocument {
	return {
		projectId: "prj-walkthrough",
		schemaVersion: 2,
		revision: { counter: 0, hash: HASH64 },
		metadata: {
			title: "walkthrough",
			createdAtMs: 0,
			updatedAtMs: 0,
			host: { platform: "web", appVersion: "0.5.0" },
		},
		providers: {},
		timeline: {
			durationMicroseconds: 4_000_000,
			frameRateNumerator: 30,
			frameRateDenominator: 1,
			sampleRate: 48_000,
			channels: 2,
		},
		scenes: [
			{
				sceneId: "scene-main",
				ownerFeatureId: "rimecut.timeline",
				payloadSchemaVersion: 1,
				payloadHash: HASH64,
				payload: scenePayload(),
			},
		],
	};
}

describe("HeadlessProjectAdapter.executeTimelineEdit (Task 1.5)", () => {
	let engine: HeadlessEngine;
	let session: HeadlessSession;
	let adapter: HeadlessProjectAdapter;

	beforeEach(async () => {
		engine = createInMemoryEngine({
			hashFactory: async (input) =>
				`sha:${input.length.toString(16).padStart(60, "0")}`,
			editExecutor: (document, command) =>
				Promise.resolve(trimScenePayload(document, command)),
		});
		session = await engine.openSession({ document: seedDocument() });
		adapter = createHeadlessProjectAdapter(session);
	});

	test("forwards a parsed trim command and returns the edit result", async () => {
		const command = parseTimelineEditCommand({
			kind: "timeline.trim",
			commandId: "ui-trim-1",
			expectedRevision: 0,
			sceneId: "scene-main",
			payload: { payloadVersion: 1, elementId: "el-1", duration: 180_000 },
		});
		if (!command) throw new Error("fixture trim must parse");
		const result = await adapter.executeTimelineEdit(command);
		expect(result.status).toBe("applied");
		if (result.status !== "applied") return;
		expect(result.commandId).toBe("ui-trim-1");
		expect(result.nextRevision.counter).toBe(1);
		const snapshot = await session.snapshot();
		const element = (
			snapshot.scenes[0].payload as {
				tracks: { main: { elements: Array<{ duration: number }> } };
			}
		).tracks.main.elements[0];
		expect(element.duration).toBe(180_000);
	});

	test("serialises edits through the same dispatch queue as apply()", async () => {
		const seen: string[] = [];
		const command = (id: string): TimelineEditCommand => {
			const parsed = parseTimelineEditCommand({
				kind: "timeline.trim",
				commandId: id,
				expectedRevision: 0,
				sceneId: "scene-main",
				payload: { payloadVersion: 1, elementId: "el-1", duration: 100_000 },
			});
			if (!parsed) throw new Error("parse");
			return parsed;
		};
		const first = adapter
			.executeTimelineEdit(command("ui-a"))
			.then((result: TimelineEditResult) => {
				seen.push(`a:${result.status}`);
			});
		const second = adapter
			.executeTimelineEdit(command("ui-b"))
			.then((result: TimelineEditResult) => {
				seen.push(`b:${result.status}`);
			});
		await Promise.all([first, second]);
		// Both resolve; the second (same expectedRevision 0) must have
		// been rejected as stale because the queue ran it after the
		// first applied — proving serialisation, not parallel dispatch.
		expect(seen).toContain("a:applied");
		expect(seen).toContain("b:failed");
	});
	test("publishes applied edits and history payloads as scene updates", async () => {
		const scenes: unknown[] = [];
		const unsubscribe = adapter.subscribeScenePatches((patch) => {
			if (patch.kind === "document") scenes.push(...(patch.scenes ?? []));
		});
		try {
			const result = await adapter.executeTimelineEdit({
				kind: "timeline.trim",
				commandId: "published-trim",
				expectedRevision: 0,
				sceneId: "scene-main",
				payload: { payloadVersion: 1, elementId: "el-1", duration: 180_000 },
			});
			if (result.status !== "applied") throw new Error("edit must apply");
			expect(JSON.parse(JSON.stringify(scenes))).toEqual([
				result.document.scenes[0].payload,
			]);
			expect(scenes[0]).toHaveProperty(
				"createdAt",
				new Date("2026-10-13T00:00:00Z"),
			);
			expect(scenes[0]).toHaveProperty(
				"updatedAt",
				new Date("2026-10-13T00:00:00Z"),
			);
			const undo = await adapter.undoTimelineEdit();
			if (undo.status !== "applied") throw new Error("undo must apply");
			expect(JSON.parse(JSON.stringify(scenes[1]))).toEqual(
				seedDocument().scenes[0].payload,
			);
			const redo = await adapter.redoTimelineEdit();
			if (redo.status !== "applied") throw new Error("redo must apply");
			expect(JSON.parse(JSON.stringify(scenes[2]))).toEqual(
				result.document.scenes[0].payload,
			);
		} finally {
			unsubscribe();
		}
	});
	test("cross-track move selection follows commit, undo and redo without changing selection on rejection", async () => {
		const editor = Object.create(null) as EditorCore;
		let activeScene = scenePayload() as unknown as TScene;
		Object.assign(editor, {
			project: {
				getActiveOrNull: () => ({ metadata: { id: "project-main" } }),
			},
			scenes: {
				getActiveSceneOrNull: () => activeScene,
				updateSceneTracks: ({ tracks }: { tracks: TScene["tracks"] }) => {
					activeScene = { ...activeScene, tracks };
				},
				getHeadlessAdapter: () => adapter,
			},
			selection: new SelectionManager(editor),
			command: new CommandManager(editor),
			timeline: new TimelineManager(editor),
		});
		const unsubscribe = adapter.subscribeScenePatches((patch) => {
			if (patch.kind !== "document") return;
			const projected = patch.scenes?.find(
				(scene) => scene.id === activeScene.id,
			);
			if (projected) activeScene = projected;
		});
		const original = [{ trackId: "main", elementId: "el-1" }];
		const moved = [{ trackId: "overlay-1", elementId: "el-1" }];
		editor.selection.setSelectedElements({ elements: original });
		try {
			await editor.timeline.moveElements({
				moves: [
					{
						sourceTrackId: "main",
						targetTrackId: "overlay-1",
						elementId: "el-1",
						newStartTime: 120_000 as never,
					},
				],
			});
			expect(editor.selection.getSelectedElements()).toEqual(moved);
			expect(activeScene.tracks.main.elements).toEqual([]);
			expect(
				Number(activeScene.tracks.overlay[0]?.elements[0]?.startTime),
			).toBe(120_000);
			await editor.command.undo();
			expect(editor.selection.getSelectedElements()).toEqual(original);
			expect(Number(activeScene.tracks.main.elements[0]?.startTime)).toBe(0);
			expect(JSON.parse(JSON.stringify(activeScene.tracks))).toEqual(
				((await session.snapshot()).scenes[0].payload as unknown as TScene)
					.tracks,
			);
			await expect(
				editor.timeline.moveElements({
					moves: [
						{
							sourceTrackId: "overlay-1",
							targetTrackId: "main",
							elementId: "el-1",
							newStartTime: 0 as never,
						},
					],
				}),
			).rejects.toThrow("Source track or element not found");
			await editor.command.redo();
			expect(editor.selection.getSelectedElements()).toEqual(moved);
			const beforeFailure = await session.snapshot();
			await expect(
				editor.timeline.moveElements({
					moves: [
						{
							sourceTrackId: "overlay-1",
							targetTrackId: "missing",
							elementId: "el-1",
							newStartTime: 0 as never,
						},
					],
				}),
			).rejects.toThrow("timeline.move rejected");
			expect(editor.selection.getSelectedElements()).toEqual(moved);
			expect(await session.snapshot()).toEqual(beforeFailure);
			expect(editor.command.historyLength).toBe(1);
			await editor.timeline.moveElements({
				moves: [
					{
						sourceTrackId: "overlay-1",
						targetTrackId: "main",
						elementId: "el-1",
						newStartTime: 0 as never,
					},
				],
			});
			expect(activeScene.tracks.overlay).toEqual([]);
			expect(
				((await session.snapshot()).scenes[0].payload as unknown as TScene)
					.tracks.overlay,
			).toEqual([]);
			await editor.command.undo();
			expect(activeScene.tracks.overlay[0]?.elements[0]?.id).toBe("el-1");
			expect(editor.selection.getSelectedElements()).toEqual(moved);
		} finally {
			unsubscribe();
			await session.dispose();
		}
	});
	test("grouped production move creates ordered tracks in one commit and restores selection with undo", async () => {
		const document = seedDocument();
		const payload = document.scenes[0].payload as unknown as TScene;
		payload.tracks.main.elements.push({
			...payload.tracks.main.elements[0],
			id: "el-2",
			startTime: 240_000 as never,
		});
		const groupSession = await engine.openSession({ document });
		const groupAdapter = createHeadlessProjectAdapter(groupSession);
		const editor = Object.create(null) as EditorCore;
		let activeScene = payload;
		Object.assign(editor, {
			project: {
				getActiveOrNull: () => ({ metadata: { id: "project-main" } }),
			},
			scenes: {
				getActiveSceneOrNull: () => activeScene,
				getHeadlessAdapter: () => groupAdapter,
			},
			selection: new SelectionManager(editor),
			command: new CommandManager(editor),
			timeline: new TimelineManager(editor),
		});
		const unsubscribe = groupAdapter.subscribeScenePatches((patch) => {
			if (patch.kind !== "document") return;
			const projected = patch.scenes?.find(
				(scene) => scene.id === activeScene.id,
			);
			if (projected) activeScene = projected;
		});
		const original = [
			{ trackId: "main", elementId: "el-1" },
			{ trackId: "main", elementId: "el-2" },
		];
		editor.selection.setSelectedElements({ elements: original });
		try {
			await editor.timeline.moveElements({
				createTracks: [{ id: "new-track", type: "video", index: 0 }],
				moves: original.map((entry, index) => ({
					sourceTrackId: entry.trackId,
					elementId: entry.elementId,
					targetTrackId: "new-track",
					newStartTime: (index * 240_000) as never,
				})),
			});
			expect((await groupSession.snapshot()).revision.counter).toBe(1);
			expect(activeScene.tracks.main.elements).toEqual([]);
			expect(activeScene.tracks.overlay.map((track) => track.id)).toEqual([
				"new-track",
			]);
			expect(
				activeScene.tracks.overlay[0].elements.map((element) => element.id),
			).toEqual(["el-1", "el-2"]);
			const moved = original.map((entry) => ({
				...entry,
				trackId: "new-track",
			}));
			expect(editor.selection.getSelectedElements()).toEqual(moved);
			await editor.command.undo();
			expect(activeScene.tracks).toEqual(payload.tracks);
			expect(editor.selection.getSelectedElements()).toEqual(original);
			await editor.command.redo();
			expect(editor.selection.getSelectedElements()).toEqual(moved);
			const beforeFailure = await groupSession.snapshot();
			await expect(
				editor.timeline.moveElements({
					createTracks: [{ id: "rollback", type: "video", index: 0 }],
					moves: [
						{
							sourceTrackId: "new-track",
							elementId: "el-1",
							targetTrackId: "rollback",
							newStartTime: 0 as never,
						},
						{
							sourceTrackId: "new-track",
							elementId: "el-2",
							targetTrackId: "missing",
							newStartTime: 0 as never,
						},
					],
				}),
			).rejects.toThrow("timeline.move rejected");
			expect(await groupSession.snapshot()).toEqual(beforeFailure);
			expect(editor.selection.getSelectedElements()).toEqual(moved);
			expect(editor.command.historyLength).toBe(1);
		} finally {
			unsubscribe();
			await groupSession.dispose();
		}
	});
	test("multi-split uses one Session commit with authoritative right identities and stable undo redo", async () => {
		const input = seedDocument();
		const initial = input.scenes[0].payload as unknown as TScene;
		const videoTrack = initial.tracks.overlay[0];
		if (videoTrack.type !== "video")
			throw new Error("fixture overlay must be video");
		videoTrack.elements.push({
			...initial.tracks.main.elements[0],
			id: "overlay-clip",
		});
		const splitSession = await engine.openSession({ document: input });
		const splitAdapter = createHeadlessProjectAdapter(splitSession);
		const editor = Object.create(null) as EditorCore;
		let activeScene = initial;
		Object.assign(editor, {
			project: {
				getActiveOrNull: () => ({ metadata: { id: "project-main" } }),
			},
			scenes: {
				getActiveSceneOrNull: () => activeScene,
				getHeadlessAdapter: () => splitAdapter,
			},
			selection: new SelectionManager(editor),
			command: new CommandManager(editor),
			timeline: new TimelineManager(editor),
		});
		const unsubscribe = splitAdapter.subscribeScenePatches((patch) => {
			if (patch.kind !== "document") return;
			const projected = patch.scenes?.find(
				(scene) => scene.id === activeScene.id,
			);
			if (projected) activeScene = projected;
		});
		const original = [
			{ trackId: "main", elementId: "el-1" },
			{ trackId: "overlay-1", elementId: "overlay-clip" },
		];
		editor.selection.setSelectedElements({ elements: original });
		try {
			const right = await editor.timeline.splitElements({
				elements: original,
				splitTime: 120_000 as never,
			});
			expect(right).toHaveLength(2);
			expect(new Set(right.map((entry) => entry.elementId)).size).toBe(2);
			expect(editor.selection.getSelectedElements()).toEqual(right);
			expect((await splitSession.snapshot()).revision.counter).toBe(1);
			expect(activeScene.tracks.main.elements[1].id).toBe(
				right.find((entry) => entry.trackId === "main")!.elementId,
			);
			expect(activeScene.tracks.overlay[0].elements[1].id).toBe(
				right.find((entry) => entry.trackId === "overlay-1")!.elementId,
			);
			const committed = structuredClone(activeScene.tracks);
			await editor.command.undo();
			expect(activeScene.tracks).toEqual(initial.tracks);
			expect(editor.selection.getSelectedElements()).toEqual(original);
			await editor.command.redo();
			expect(activeScene.tracks).toEqual(committed);
			expect(editor.selection.getSelectedElements()).toEqual(right);
			const beforeNoop = await splitSession.snapshot();
			expect(
				await editor.timeline.splitElements({
					elements: right,
					splitTime: 120_000 as never,
				}),
			).toEqual([]);
			expect(await splitSession.snapshot()).toEqual(beforeNoop);
			expect(editor.command.historyLength).toBe(1);
		} finally {
			unsubscribe();
			await splitSession.dispose();
		}
	});
	test("multi-delete keeps equal IDs on different tracks independent through one commit and history", async () => {
		const input = seedDocument();
		const initial = input.scenes[0].payload as unknown as TScene;
		const target = initial.tracks.overlay[0];
		if (target.type !== "video")
			throw new Error("fixture overlay must be video");
		target.elements.push({
			...initial.tracks.main.elements[0],
			id: "el-1",
		});
		const deleteSession = await engine.openSession({ document: input });
		const deleteAdapter = createHeadlessProjectAdapter(deleteSession);
		const editor = Object.create(null) as EditorCore;
		let activeScene = initial;
		Object.assign(editor, {
			project: {
				getActiveOrNull: () => ({ metadata: { id: "project-main" } }),
			},
			scenes: {
				getActiveSceneOrNull: () => activeScene,
				getHeadlessAdapter: () => deleteAdapter,
			},
			selection: new SelectionManager(editor),
			command: new CommandManager(editor),
			timeline: new TimelineManager(editor),
		});
		const unsubscribe = deleteAdapter.subscribeScenePatches((patch) => {
			if (patch.kind !== "document") return;
			const projected = patch.scenes?.find(
				(scene) => scene.id === activeScene.id,
			);
			if (projected) activeScene = projected;
		});
		const selected = [
			{ trackId: "main", elementId: "el-1" },
			{ trackId: "overlay-1", elementId: "el-1" },
		];
		editor.selection.setSelectedElements({ elements: selected });
		const tracking = { frame: 0, time: 0, points: [] };
		appendTrackingHistory("el-1", "marker", tracking);
		useTrackingStore.getState().setLatestResult("el-1", "marker", tracking);
		try {
			await editor.timeline.deleteElements({
				elements: [
					...selected,
					selected[0],
					{ trackId: "missing", elementId: "absent" },
				],
			});
			expect((await deleteSession.snapshot()).revision.counter).toBe(1);
			expect(activeScene.tracks.main.elements).toEqual([]);
			expect(activeScene.tracks.overlay).toEqual([]);
			expect(editor.selection.getSelectedElements()).toEqual([]);
			expect(snapshotTrackingHistory("el-1", ["marker"])).toEqual({});
			expect(
				useTrackingStore.getState().latestByMarker["el-1::marker"],
			).toBeUndefined();
			await editor.command.undo();
			expect(activeScene.tracks).toEqual(initial.tracks);
			expect(editor.selection.getSelectedElements()).toEqual(selected);
			appendTrackingHistory("el-1", "marker", tracking);
			useTrackingStore.getState().setLatestResult("el-1", "marker", tracking);
			await editor.command.redo();
			expect(activeScene.tracks.main.elements).toEqual([]);
			expect(editor.selection.getSelectedElements()).toEqual([]);
			expect(editor.command.historyLength).toBe(1);
			expect(snapshotTrackingHistory("el-1", ["marker"])).toEqual({});
			expect(
				useTrackingStore.getState().latestByMarker["el-1::marker"],
			).toBeUndefined();
		} finally {
			unsubscribe();
			await deleteSession.dispose();
		}
	});
	test("rejected delete preserves selection history and tracking caches", async () => {
		const input = seedDocument();
		const initial = input.scenes[0].payload as unknown as TScene;
		Object.assign(initial.tracks.main, { transitions: [42] });
		const deleteSession = await engine.openSession({ document: input });
		const deleteAdapter = createHeadlessProjectAdapter(deleteSession);
		const editor = Object.create(null) as EditorCore;
		Object.assign(editor, {
			project: {
				getActiveOrNull: () => ({ metadata: { id: "project-main" } }),
			},
			scenes: {
				getActiveSceneOrNull: () => initial,
				getHeadlessAdapter: () => deleteAdapter,
			},
			selection: new SelectionManager(editor),
			command: new CommandManager(editor),
			timeline: new TimelineManager(editor),
		});
		const selected = [{ trackId: "main", elementId: "el-1" }];
		editor.selection.setSelectedElements({ elements: selected });
		const tracking = { frame: 0, time: 0, points: [] };
		appendTrackingHistory("el-1", "reject-marker", tracking);
		useTrackingStore
			.getState()
			.setLatestResult("el-1", "reject-marker", tracking);
		try {
			const before = await deleteSession.snapshot();
			await expect(
				editor.timeline.deleteElements({ elements: selected }),
			).rejects.toThrow("timeline.delete rejected");
			expect(await deleteSession.snapshot()).toEqual(before);
			expect(editor.selection.getSelectedElements()).toEqual(selected);
			expect(editor.command.historyLength).toBe(0);
			expect(
				snapshotTrackingHistory("el-1", ["reject-marker"])["reject-marker"],
			).toHaveLength(1);
			expect(
				useTrackingStore.getState().latestByMarker["el-1::reject-marker"],
			).toEqual(tracking);
		} finally {
			removeElementTrackingHistory("el-1");
			useTrackingStore.getState().removeElementResults("el-1");
			await deleteSession.dispose();
		}
	});
});
