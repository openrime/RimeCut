/** Settled trim uses Session authority; pushHistory=false remains local preview cleanup. */
import { describe, expect, test } from "bun:test";
import type {
	TimelineEditCommand,
	TimelineEditResult,
} from "@rimecut/api/headless";
import type { HeadlessProjectAdapter } from "../headless-project-adapter";
import type { EditorCore } from "../../index";
import { CommandManager } from "../commands";
import { SelectionManager } from "../selection-manager";
import { TimelineManager } from "../timeline-manager";

function makeEditor(): EditorCore {
	return {
		command: { pushProtocolEdit: () => {}, isRippleEnabled: false },
		media: { getAssets: () => [] },
		project: { getActiveOrNull: () => ({ metadata: { id: "project-main" } }) },
		scenes: {
			getActiveSceneOrNull: () => null,
			getHeadlessAdapter: () => null,
			updateSceneTracks: () => {},
		},
	} as unknown as EditorCore;
}

function sceneWithElement() {
	return {
		id: "scene-main",
		tracks: {
			main: {
				id: "main",
				type: "video",
				elements: [
					{ id: "el-1", startTime: 0, duration: 10, trimStart: 0, trimEnd: 0 },
				],
			},
			overlay: [],
			audio: [],
		},
	};
}

type DuplicateFixtureElement = {
	id: string;
	type: "video";
	name: string;
	startTime: number;
	duration: number;
	trimStart: number;
	trimEnd: number;
	params: Record<string, never>;
};

type DuplicateFixtureTrack = {
	id: string;
	type: "video";
	name: string;
	elements: DuplicateFixtureElement[];
	hidden?: boolean;
};

type DuplicateFixtureScene = {
	id: string;
	tracks: {
		main: DuplicateFixtureTrack;
		overlay: DuplicateFixtureTrack[];
		audio: DuplicateFixtureTrack[];
	};
};

type DuplicateOutput = {
	trackId: string;
	elementId: string;
};

function duplicateScene(): DuplicateFixtureScene {
	return {
		id: "scene-main",
		tracks: {
			main: {
				id: "main",
				type: "video",
				name: "Main",
				elements: [
					{
						id: "el-1",
						type: "video",
						name: "main clip",
						startTime: 0,
						duration: 10,
						trimStart: 0,
						trimEnd: 0,
						params: {},
					},
				],
			},
			overlay: [
				{
					id: "overlay-source",
					type: "video",
					name: "Overlay",
					elements: [
						{
							id: "overlay-el",
							type: "video",
							name: "overlay clip",
							startTime: 0,
							duration: 10,
							trimStart: 0,
							trimEnd: 0,
							params: {},
						},
					],
				},
			],
			audio: [],
		},
	};
}

function duplicateResult(
	scene: DuplicateFixtureScene,
	copied: readonly DuplicateOutput[] = [
		{ trackId: "copied-track", elementId: "copied-el" },
	],
): TimelineEditResult {
	return {
		status: "applied",
		commandId: "duplicate",
		nextRevision: { counter: 1, hash: "0".repeat(64) },
		patch: { ops: [] },
		undoToken: "duplicate-undo",
		document: {
			scenes: [
				{
					sceneId: scene.id,
					payload: {
						...scene,
						tracks: {
							...scene.tracks,
							overlay: [
								...copied.map(({ trackId, elementId }) => ({
									id: trackId,
									type: "video",
									name: "Video 1",
									hidden: false,
									elements: [
										{ ...scene.tracks.main.elements[0], id: elementId },
									],
								})),
								...scene.tracks.overlay,
							],
						},
					},
				},
			],
		} as never,
	};
}

function duplicateManager(options: {
	execute: (command: TimelineEditCommand) => Promise<TimelineEditResult>;
}) {
	const editor = Object.create(null) as EditorCore;
	let activeScene = duplicateScene();
	let history: { undoToken?: string; redoToken?: string } = {};
	const adapter = {
		historyOwner: Symbol("test-history"),
		describeRevision: () => 0,
		getHistoryState: () => history,
		executeTimelineEdit: async (command: TimelineEditCommand) => {
			const result = await options.execute(command);
			if (result.status === "applied")
				history = { undoToken: result.undoToken };
			return result;
		},
		undoTimelineEdit: async () => {
			history = { redoToken: "duplicate-undo" };
			return { status: "applied" } as never;
		},
		redoTimelineEdit: async () => {
			history = { undoToken: "duplicate-undo" };
			return { status: "applied" } as never;
		},
	} as unknown as HeadlessProjectAdapter;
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
	return {
		editor,
		setActiveScene: (scene: DuplicateFixtureScene) => {
			activeScene = scene;
		},
	};
}

describe("TimelineManager settled trim route", () => {
	test("attached Session routes settled trim through executeTimelineEdit", async () => {
		const sent: TimelineEditCommand[] = [];
		const adapter: HeadlessProjectAdapter = {
			historyOwner: Symbol("test-history"),
			executeTimelineEdit: async (command: TimelineEditCommand) => {
				sent.push(command);
				return {
					status: "applied",
					commandId: command.commandId,
					nextRevision: { counter: 1, hash: "0".repeat(64) },
					patch: { ops: [] },
					undoToken: "undo-x",
					document: {} as never,
				} satisfies TimelineEditResult;
			},
			describeRevision: () => 0,
		} as unknown as HeadlessProjectAdapter;
		const editor = makeEditor();
		editor.scenes.getHeadlessAdapter = () => adapter;
		editor.scenes.getActiveSceneOrNull = () => sceneWithElement() as never;
		const manager = new TimelineManager(editor);
		await manager.updateElementTrim({
			elementId: "el-1",
			trimStart: 0 as never,
			trimEnd: 5 as never,
			startTime: 2 as never,
			duration: 5 as never,
		});
		expect(sent).toHaveLength(1);
		expect(sent[0].kind).toBe("timeline.trim");
		expect(sent[0].payload).toEqual({
			payloadVersion: 1,
			elementId: "el-1",
			trimStart: 0,
			trimEnd: 5,
			startTime: 2,
			duration: 5,
			ripplePolicy: "leave",
		});
	});

	test("settled trim uses the Session path by default, without the removed flag", async () => {
		const sent: TimelineEditCommand[] = [];
		const adapter = {
			historyOwner: Symbol("test-history"),
			executeTimelineEdit: async (command: TimelineEditCommand) => {
				sent.push(command);
				return {
					status: "applied",
					commandId: command.commandId,
					nextRevision: { counter: 1, hash: "0".repeat(64) },
					patch: { ops: [] },
					undoToken: "undo",
					document: {} as never,
				} satisfies TimelineEditResult;
			},
			describeRevision: () => 0,
		} as unknown as HeadlessProjectAdapter;
		const editor = makeEditor();
		editor.scenes.getHeadlessAdapter = () => adapter;
		editor.scenes.getActiveSceneOrNull = () => sceneWithElement() as never;
		const manager = new TimelineManager(editor);
		await manager.updateElementTrim({
			elementId: "el-1",
			trimStart: 0 as never,
			trimEnd: 5 as never,
			duration: 5 as never,
		});
		expect(sent).toHaveLength(1);
	});
	test("unsupported generic fields reject instead of using local Command authority", async () => {
		const editor = makeEditor();
		const adapter = {
			historyOwner: Symbol("test-history"),
			describeRevision: () => 0,
			executeTimelineEdit: async () => ({ status: "applied" }),
		} as unknown as HeadlessProjectAdapter;
		editor.scenes.getHeadlessAdapter = () => adapter;
		editor.scenes.getActiveSceneOrNull = () => sceneWithElement() as never;
		await expect(
			new TimelineManager(editor).updateElements({
				updates: [
					{
						trackId: "main",
						elementId: "el-1",
						patch: { name: "Renamed", customLegacyField: true } as never,
					},
				],
			}),
		).rejects.toThrow("unsupported generic timeline element patch");
	});
	test("preview trim changes only displayed tracks and discard restores canonical tracks", async () => {
		const editor = makeEditor();
		const scene = sceneWithElement();
		const manager = new TimelineManager(editor);
		editor.scenes.getActiveSceneOrNull = () => scene as never;
		await manager.updateElementTrim({
			elementId: "el-1",
			trimStart: 0 as never,
			trimEnd: 5 as never,
			duration: 5 as never,
			pushHistory: false,
		});
		expect(scene.tracks.main.elements[0].duration).toBe(10);
		expect(manager.getPreviewTracks()?.main.elements[0].duration).toBe(
			5 as never,
		);
		manager.discardPreview();
		expect(manager.getPreviewTracks()?.main.elements[0].duration).toBe(
			10 as never,
		);
	});

	test("duplicate dispatch selects canonical copies and records protocol selection history", async () => {
		const sent: TimelineEditCommand[] = [];
		const fixture = duplicateManager({
			execute: async (command) => {
				sent.push(command);
				if (command.kind !== "timeline.duplicate")
					throw new Error("duplicate command was not dispatched");
				return duplicateResult(duplicateScene(), [
					{
						trackId: command.payload.tracks[0]!.newTrackId,
						elementId: command.payload.tracks[0]!.elements[0]!.newElementId,
					},
				]);
			},
		});
		const original = [{ trackId: "main", elementId: "el-1" }];
		fixture.editor.selection.setSelectedElements({ elements: original });

		const duplicated = await fixture.editor.timeline.duplicateElements({
			elements: original,
		});

		expect(sent).toHaveLength(1);
		const command = sent[0];
		expect(command?.kind).toBe("timeline.duplicate");
		if (command?.kind !== "timeline.duplicate")
			throw new Error("duplicate command was not dispatched");
		expect(command.payload).toMatchObject({
			payloadVersion: 1,
			tracks: [
				{
					sourceTrackId: "main",
					elements: [{ elementId: "el-1" }],
				},
			],
		});
		expect(command.payload.tracks[0]?.newTrackId).toEqual(expect.any(String));
		expect(command.payload.tracks[0]?.elements[0]?.newElementId).toEqual(
			expect.any(String),
		);
		expect(duplicated).toEqual([
			{
				trackId: command.payload.tracks[0]!.newTrackId,
				elementId: command.payload.tracks[0]!.elements[0]!.newElementId,
			},
		]);
		expect(fixture.editor.selection.getSelectedElements()).toEqual(duplicated);
		expect(fixture.editor.command.historyLength).toBe(1);

		await fixture.editor.command.undo();
		expect(fixture.editor.selection.getSelectedElements()).toEqual(original);
		await fixture.editor.command.redo();
		expect(fixture.editor.selection.getSelectedElements()).toEqual(duplicated);
	});

	test("duplicate deduplicates repeated references and presents canonical source order", async () => {
		const sent: TimelineEditCommand[] = [];
		const fixture = duplicateManager({
			execute: async (command) => {
				sent.push(command);
				if (command.kind !== "timeline.duplicate")
					throw new Error("duplicate command was not dispatched");
				const main = command.payload.tracks.find(
					(track) => track.sourceTrackId === "main",
				);
				const overlay = command.payload.tracks.find(
					(track) => track.sourceTrackId === "overlay-source",
				);
				if (!main || !overlay) throw new Error("missing duplicate tracks");
				return duplicateResult(duplicateScene(), [
					{
						trackId: main.newTrackId,
						elementId: main.elements[0]!.newElementId,
					},
					{
						trackId: overlay.newTrackId,
						elementId: overlay.elements[0]!.newElementId,
					},
				]);
			},
		});
		const duplicated = await fixture.editor.timeline.duplicateElements({
			elements: [
				{ trackId: "main", elementId: "el-1" },
				{ trackId: "overlay-source", elementId: "overlay-el" },
				{ trackId: "main", elementId: "el-1" },
			],
		});
		const command = sent[0];
		if (command?.kind !== "timeline.duplicate")
			throw new Error("duplicate command was not dispatched");
		const main = command.payload.tracks.find(
			(track) => track.sourceTrackId === "main",
		);
		const overlay = command.payload.tracks.find(
			(track) => track.sourceTrackId === "overlay-source",
		);
		if (!main || !overlay) throw new Error("missing duplicate tracks");
		expect(command.payload.tracks).toHaveLength(2);
		expect(main.elements).toHaveLength(1);
		expect(overlay.elements).toHaveLength(1);
		expect(duplicated).toEqual([
			{
				trackId: overlay.newTrackId,
				elementId: overlay.elements[0]!.newElementId,
			},
			{ trackId: main.newTrackId, elementId: main.elements[0]!.newElementId },
		]);
	});

	test("duplicate failure or Session replacement does not publish selection or protocol history", async () => {
		const original = [{ trackId: "main", elementId: "el-1" }];
		const failed = duplicateManager({
			execute: async (command) => ({
				status: "failed",
				commandId: command.commandId,
				error: { code: "project-command-rejected", message: "rejected" },
			}),
		});
		failed.editor.selection.setSelectedElements({ elements: original });
		await expect(
			failed.editor.timeline.duplicateElements({ elements: original }),
		).rejects.toThrow("timeline.duplicate rejected");
		expect(failed.editor.selection.getSelectedElements()).toEqual(original);
		expect(failed.editor.command.historyLength).toBe(0);

		let rebound: (scene: DuplicateFixtureScene) => void = () => undefined;
		const switched = duplicateManager({
			execute: async () => {
				rebound({ ...duplicateScene(), id: "other-scene" });
				switched.editor.scenes.getHeadlessAdapter = () => null;
				return duplicateResult(duplicateScene());
			},
		});
		rebound = switched.setActiveScene;
		switched.editor.selection.setSelectedElements({ elements: original });
		expect(
			await switched.editor.timeline.duplicateElements({ elements: original }),
		).toEqual([]);
		expect(switched.editor.selection.getSelectedElements()).toEqual(original);
		expect(switched.editor.command.historyLength).toBe(0);
	});
});
test("deferred timeline insert, move, split, and delete do not publish after Session switch", async () => {
	const methods = ["insert", "move", "split", "delete"] as const;
	for (const method of methods) {
		let release!: (result: TimelineEditResult) => void;
		const pending = new Promise<TimelineEditResult>((resolve) => {
			release = resolve;
		});
		const adapter: HeadlessProjectAdapter = {
			historyOwner: Symbol("test-history"),
			describeRevision: () => 0,
			executeTimelineEdit: async () => pending,
		} as unknown as HeadlessProjectAdapter;
		const editor = makeEditor();
		const original = sceneWithElement();
		let activeScene = original;
		editor.scenes.getHeadlessAdapter = () => adapter;
		editor.scenes.getActiveSceneOrNull = () => activeScene as never;
		Object.assign(editor, {
			selection: new SelectionManager(editor),
			command: new CommandManager(editor),
		});
		const manager = new TimelineManager(editor);
		editor.selection.setSelectedElements({
			elements: [{ trackId: "main", elementId: "el-1" }],
		});
		const selectionBefore = editor.selection.getSnapshot();
		const operation =
			method === "insert"
				? manager.insertElement({
						element: {
							id: "el-new",
							type: "video",
							startTime: 0,
							duration: 5,
						} as never,
						placement: { mode: "explicit", trackId: "main" },
					})
				: method === "move"
					? manager.moveElements({
							moves: [
								{
									sourceTrackId: "main",
									targetTrackId: "main",
									elementId: "el-1",
									newStartTime: 2 as never,
								},
							],
						})
					: method === "split"
						? manager.splitElements({
								elements: [{ trackId: "main", elementId: "el-1" }],
								splitTime: 5 as never,
							})
						: manager.deleteElements({
								elements: [{ trackId: "main", elementId: "el-1" }],
							});
		activeScene = { ...original, id: "new-scene" };
		release({
			status: "applied",
			commandId: "late",
			nextRevision: { counter: 1, hash: "0".repeat(64) },
			patch: { ops: [] },
			undoToken: "late-undo",
			document: {} as never,
		});
		await operation;
		expect(editor.selection.getSnapshot()).toEqual(selectionBefore);
		expect(editor.command.historyLength).toBe(0);
	}
});

test("getPreviewTracks overlays onto latest committed keyframes and tracks instead of returning a stale snapshot", () => {
	const editor = makeEditor();
	const adapter = {
		describeRevision: () => 0,
		executeTimelineEdit: async () => ({ status: "applied" }),
	} as unknown as HeadlessProjectAdapter;
	let activeScene = {
		...sceneWithElement(),
		tracks: {
			overlay: [],
			audio: [],
			main: {
				id: "main",
				type: "video",
				name: "Main",
				muted: false,
				hidden: false,
				elements: [
					{
						id: "el-1",
						type: "video",
						name: "Clip",
						mediaId: "media-1",
						startTime: 0,
						duration: 1_200_000,
						trimStart: 0,
						trimEnd: 0,
						params: { opacity: 1, "panorama.fov": 120 },
						animations: {
							"panorama.fov": {
								keys: [
									{
										id: "kf-old",
										time: 600_000,
										value: 120,
										segmentToNext: "linear",
										tangentMode: "flat",
									},
								],
							},
						},
					},
				],
			},
		},
	};
	editor.scenes.getHeadlessAdapter = () => adapter;
	editor.scenes.getActiveSceneOrNull = () => activeScene as never;
	Object.assign(editor, {
		selection: new SelectionManager(editor),
	});
	const manager = new TimelineManager(editor);

	// Start an uncommitted param preview (like a slider drag).
	manager.previewAnimationIntents({
		updates: [
			{
				trackId: "main",
				elementId: "el-1",
				updates: { params: { "panorama.fov": 135 } },
			},
		],
		intents: [
			{
				kind: "animation",
				action: "property-value",
				trackId: "main",
				elementId: "el-1",
				propertyPath: "panorama.fov",
				capturedTime: 600_000,
				value: 135,
				keyframeId: "kf-old",
				gestureToken: "tok-1",
			},
		],
	});
	const firstPreview = manager.getPreviewTracks();
	expect(manager.getPreviewTracks()).toBe(firstPreview);
	expect(firstPreview?.main.elements[0].params["panorama.fov"]).toBe(135);

	// A separate canonical commit adds a new keyframe at 1_088_000 (00:09:02)
	// while the param preview overlay is still present.
	activeScene = {
		...activeScene,
		tracks: {
			...activeScene.tracks,
			main: {
				...activeScene.tracks.main,
				elements: [
					{
						...activeScene.tracks.main.elements[0],
						animations: {
							"panorama.fov": {
								keys: [
									...activeScene.tracks.main.elements[0].animations[
										"panorama.fov"
									].keys,
									{
										id: "kf-new",
										time: 1_088_000,
										value: 281.4,
										segmentToNext: "linear",
										tangentMode: "flat",
									},
								],
							},
						},
					},
				],
			},
		},
	};
	const updatedPreview = manager.getPreviewTracks();
	expect(updatedPreview).not.toBe(firstPreview);
	expect(manager.getPreviewTracks()).toBe(updatedPreview);
	const keys = (
		updatedPreview?.main.elements[0].animations?.["panorama.fov"] as {
			keys: Array<{ id: string; time: number }>;
		}
	)?.keys;
	expect(keys.map((k) => k.id)).toEqual(["kf-old", "kf-new"]);
	expect(updatedPreview?.main.elements[0].params["panorama.fov"]).toBe(135);

	// Switching scenes never leaks the previous scene's previewTracks snapshot.
	activeScene = { ...activeScene, id: "scene-2" };
	expect(manager.getPreviewTracks()).toBe(activeScene.tracks as never);
});
