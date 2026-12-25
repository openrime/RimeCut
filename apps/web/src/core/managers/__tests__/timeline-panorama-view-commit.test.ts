/**
 * Panorama canvas pose commits are a single Session batch. These tests run the
 * real TimelineManager against a real HeadlessSession backed by the WASM/SDK
 * timeline executor, so they cover dispatch-time revalidation, fractional
 * precision, history and redo behaviour rather than planner internals.
 */
import { describe, expect, test } from "bun:test";
import { executeTimelineEditJson } from "rimecut-wasm";
import {
	parseTimelineEditCommand,
	type HeadlessSession,
	type ProjectDocument,
	type TimelineEditCommand,
} from "@rimecut/api/headless";
import { createInMemoryEngine } from "@rimecut/api/headless/host";
import type { EditOutcome } from "@rimecut/api/headless/host";
import type { EditorCore } from "@/core";
import { CommandManager } from "@/core/managers/commands";
import {
	createHeadlessProjectAdapter,
	type HeadlessProjectAdapter,
} from "@/core/managers/headless-project-adapter";
import { ScenesManager } from "@/core/managers/scenes-manager";
import { SelectionManager } from "@/core/managers/selection-manager";
import { TimelineManager } from "@/core/managers/timeline-manager";
import {
	elementParamRegistry,
	invalidateKeyframableParamCache,
	type ElementParamDefinition,
} from "@/lib/params/registry";
import { panoramaElementParams } from "../../../../../../packages/plugin-panorama/src/params";
import type { SceneTracks, TScene, VideoElement } from "@/lib/timeline";
import { mediaTime, type MediaTime } from "@/lib/wasm";

const HASH64 = "0".repeat(64);
const target = { trackId: "main", elementId: "panorama-clip" };
const PLAYHEAD_TICKS = 120_000;

// The panorama plugin registers these params when the editor initialises.
// Registering them here gives the animation descriptor builder the same
// production step metadata the canvas commit consumes.
elementParamRegistry.register("video", [
	...elementParamRegistry.get("video"),
	...(panoramaElementParams as unknown as ElementParamDefinition[]),
]);
invalidateKeyframableParamCache();

type RawElement = Record<string, unknown> & {
	id: string;
	params: Record<string, unknown>;
	startTime: number;
	duration: number;
};
type RawScene = {
	id: string;
	tracks: {
		main: { id: string; elements: RawElement[] };
		overlay: Array<{ id: string; elements: RawElement[] }>;
		audio: Array<{ id: string; elements: RawElement[] }>;
	};
};

const time = (ticks: number): MediaTime => mediaTime({ ticks });

function panoramaElement(overrides: Partial<VideoElement> = {}): VideoElement {
	return {
		id: target.elementId,
		type: "video",
		name: "Panorama clip",
		mediaId: "pano-media",
		startTime: time(0),
		duration: time(240_000),
		trimStart: time(0),
		trimEnd: time(0),
		sourceDuration: time(2_400_000),
		params: {
			"panorama.pan": 0,
			"panorama.tilt": 10,
			"panorama.roll": 0,
		},
		...overrides,
	};
}

function sceneFixture(overrides: Partial<VideoElement> = {}): TScene {
	return {
		id: "scene-main",
		name: "main",
		isMain: true,
		order: 0,
		bookmarks: [],
		createdAt: new Date("2026-01-01T00:00:00.000Z"),
		updatedAt: new Date("2026-01-01T00:00:00.000Z"),
		tracks: {
			main: {
				id: "main",
				type: "video",
				name: "Main",
				hidden: false,
				muted: false,
				elements: [panoramaElement(overrides)],
			},
			overlay: [],
			audio: [],
		},
	};
}

function documentFixture(tracks: SceneTracks): ProjectDocument {
	const scene = { ...sceneFixture(), tracks };
	return {
		projectId: "prj-panorama",
		schemaVersion: 2,
		revision: { counter: 0, hash: HASH64 },
		metadata: {
			title: "panorama commit",
			createdAtMs: 0,
			updatedAtMs: 0,
			host: { platform: "web", appVersion: "0.5.0" },
		},
		providers: {},
		timeline: {
			durationMicroseconds: 8_000_000,
			frameRateNumerator: 30,
			frameRateDenominator: 1,
			sampleRate: 48_000,
			channels: 2,
		},
		currentSceneId: scene.id,
		scenes: [
			{
				sceneId: scene.id,
				ownerFeatureId: "rimecut.timeline",
				payloadSchemaVersion: 1,
				payloadHash: HASH64,
				payload: JSON.parse(JSON.stringify(scene)),
			},
		],
	} as ProjectDocument;
}

type Deferred = {
	entered: Promise<void>;
	gate: Promise<void>;
	enter: () => void;
	release: () => void;
};

function defer(): Deferred {
	const entered = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	return {
		entered: entered.promise,
		gate: gate.promise,
		enter: entered.resolve,
		release: gate.resolve,
	};
}

interface Fixture {
	editor: EditorCore;
	session: HeadlessSession;
	adapter: HeadlessProjectAdapter;
	commands: TimelineEditCommand[];
	outcomes: EditOutcome[];
	active: () => RawScene;
	seek: (ticks: number) => void;
	setPlaying: (playing: boolean) => void;
	pauseNext: () => Deferred;
	pauseNextSnapshot: () => Deferred;
	dispose: () => Promise<void>;
}

async function openFixture({
	tracks = sceneFixture().tracks,
}: {
	tracks?: SceneTracks;
} = {}): Promise<Fixture> {
	const document = documentFixture(tracks);
	const commands: TimelineEditCommand[] = [];
	const outcomes: EditOutcome[] = [];
	let nextGate: Deferred | undefined;
	const session = await createInMemoryEngine({
		editExecutor: async (draft, command) => {
			commands.push(structuredClone(command));
			const gate = nextGate;
			nextGate = undefined;
			if (gate) {
				gate.enter();
				await gate.gate;
			}
			const outcome = JSON.parse(
				executeTimelineEditJson(JSON.stringify(draft), JSON.stringify(command)),
			) as EditOutcome;
			outcomes.push(outcome);
			return outcome;
		},
	}).openSession({ document });
	// The adapter awaits a fresh snapshot before `prepare`, so tests can hold
	// that exact dispatch point to mutate editor/session state deterministically.
	let nextSnapshotGate: Deferred | undefined;
	const originalSnapshot = session.snapshot.bind(session);
	Object.defineProperty(session, "snapshot", {
		configurable: true,
		value: async () => {
			const gate = nextSnapshotGate;
			nextSnapshotGate = undefined;
			if (gate) {
				gate.enter();
				await gate.gate;
			}
			return originalSnapshot();
		},
	});
	const adapter = createHeadlessProjectAdapter(session);
	let playhead = time(PLAYHEAD_TICKS);
	let playing = false;
	const editor = Object.create(null) as EditorCore;
	const project = {
		metadata: { id: document.projectId },
		scenes: [],
		currentSceneId: "scene-main",
		settings: { canvasSize: { width: 1920, height: 1080 } },
	};
	Object.assign(editor, {
		getHeadlessSession: () => session,
		project: {
			getActive: () => project,
			getActiveOrNull: () => project,
			setActiveProject: ({ project: next }: { project: typeof project }) => {
				Object.assign(project, next);
			},
		},
		save: { markDirty: () => undefined },
		media: { getAssets: () => [] },
		playback: {
			getCurrentTime: () => playhead,
			getIsPlaying: () => playing,
			seek: ({ time: next }: { time: MediaTime }) => {
				playhead = next;
			},
			onUpdate: () => () => undefined,
			onSeek: () => () => undefined,
			subscribe: () => () => undefined,
		},
	});
	Object.assign(editor, {
		scenes: new ScenesManager(editor),
		selection: new SelectionManager(editor),
		command: new CommandManager(editor),
		timeline: new TimelineManager(editor),
	});
	editor.scenes.initializeScenes({
		scenes: [
			{
				...sceneFixture(),
				tracks,
				createdAt: new Date("2026-01-01T00:00:00.000Z"),
				updatedAt: new Date("2026-01-01T00:00:00.000Z"),
			},
		],
		currentSceneId: "scene-main",
	});
	editor.scenes.attachHeadlessSession(adapter);
	editor.selection.setSelectedElements({ elements: [target] });
	return {
		editor,
		session,
		adapter,
		commands,
		outcomes,
		active: () =>
			JSON.parse(JSON.stringify(editor.scenes.getActiveScene())) as RawScene,
		seek: (ticks) => {
			playhead = time(ticks);
		},
		setPlaying: (value) => {
			playing = value;
		},
		pauseNext: () => {
			nextGate = defer();
			return nextGate;
		},
		pauseNextSnapshot: () => {
			nextSnapshotGate = defer();
			return nextSnapshotGate;
		},
		dispose: async () => {
			editor.scenes.attachHeadlessSession(null);
			await session.dispose();
		},
	};
}

function historyLength(f: Fixture): number {
	return f.editor.command.historyLength;
}

async function seedRedo(f: Fixture): Promise<void> {
	await f.editor.timeline.editAnimationIntents({
		edits: [
			{
				kind: "animation",
				...target,
				action: "upsert",
				propertyPath: "opacity",
				time: 0,
				value: 0.5,
				keyframeId: "redo-seed",
			},
		],
	});
	await f.editor.command.undo();
	expect(historyLength(f)).toBe(0);
	expect(f.editor.command.canRedo()).toBe(true);
}

/**
 * Occupies the timeline mutation queue until released. The blocked operation
 * is rejected by the real executor, so it never records history or clears
 * redo; the panorama commit queued behind it revalidates against the live
 * document when the queue advances.
 */
async function blockQueue(f: Fixture): Promise<{
	readonly settled: Promise<unknown>;
	gate: Deferred;
}> {
	const gate = f.pauseNext();
	const settled = f.editor.timeline
		.editAnimationIntents({
			edits: [
				{
					kind: "animation",
					...target,
					action: "property-value",
					propertyPath: "opacity",
					capturedTime: 0,
					value: "not-a-number" as unknown as number,
					keyframeId: "queued-blocker",
				},
			],
		})
		.catch((error: unknown) => error);
	await gate.entered;
	return { settled, gate };
}

const fractionalPose = {
	pan: 91.24999999999676,
	tilt: 89.18842787498681,
	roll: 361.25,
};

describe("panorama pose commit through Session", () => {
	test("commits the whole fractional pose atomically and preserves exact values", async () => {
		const f = await openFixture();
		try {
			const before = await f.session.snapshot();
			const result = await f.editor.timeline.commitPanoramaView({
				trackId: target.trackId,
				elementId: target.elementId,
				localTime: time(PLAYHEAD_TICKS),
				values: fractionalPose,
			});
			expect(result).toEqual({
				status: "committed",
				changedAxes: ["pan", "tilt", "roll"],
				keyframedAxes: [],
				staticAxes: ["pan", "tilt", "roll"],
			});
			expect(f.commands).toHaveLength(1);
			expect(f.commands[0].kind).toBe("timeline.batch");
			const params = f.active().tracks.main.elements[0].params;
			expect(params["panorama.pan"]).toBe(fractionalPose.pan);
			expect(params["panorama.tilt"]).toBe(fractionalPose.tilt);
			expect(params["panorama.roll"]).toBe(fractionalPose.roll);
			expect(historyLength(f)).toBe(1);
			expect(f.editor.command.canRedo()).toBe(false);

			await f.editor.command.undo();
			const restored = await f.session.snapshot();
			expect(restored).toEqual({ ...before, revision: restored.revision });
			expect(restored.revision.counter).toBe(before.revision.counter + 2);
			expect(historyLength(f)).toBe(0);
			expect(f.editor.command.canRedo()).toBe(true);
		} finally {
			await f.dispose();
		}
	});

	test("writes keyed axes with the existing key identity, precision and interpolation", async () => {
		const channel = {
			keys: [
				{
					id: "pan-key",
					time: PLAYHEAD_TICKS,
					value: 0.5,
					segmentToNext: "bezier",
					tangentMode: "aligned",
				},
			],
			extrapolation: { before: "hold", after: "hold" },
		};
		const tracks = sceneFixture({
			params: {
				"panorama.pan": 0.5,
				"panorama.tilt": 10,
				"panorama.roll": 0,
			},
			animations: { "panorama.pan": channel } as never,
		}).tracks;
		const f = await openFixture({ tracks });
		try {
			const result = await f.editor.timeline.commitPanoramaView({
				trackId: target.trackId,
				elementId: target.elementId,
				localTime: time(PLAYHEAD_TICKS),
				values: { ...fractionalPose, tilt: 10, roll: 0 },
			});
			expect(result).toMatchObject({
				status: "committed",
				changedAxes: ["pan"],
				keyframedAxes: ["pan"],
				staticAxes: [],
			});
			const key = (
				f.active().tracks.main.elements[0].animations as Record<
					string,
					{ keys: Array<Record<string, unknown>> }
				>
			)["panorama.pan"].keys[0];
			expect(key.id).toBe("pan-key");
			expect(key.value).toBe(fractionalPose.pan);
			expect(key.segmentToNext).toBe("bezier");
			expect(key.tangentMode).toBe("aligned");
			expect(historyLength(f)).toBe(1);
		} finally {
			await f.dispose();
		}
	});

	test("a queued deselection rejects the gesture without history or redo loss", async () => {
		const f = await openFixture();
		try {
			await seedRedo(f);
			const before = await f.session.snapshot();
			const { settled, gate } = await blockQueue(f);
			const pending = f.editor.timeline.commitPanoramaView({
				trackId: target.trackId,
				elementId: target.elementId,
				localTime: time(PLAYHEAD_TICKS),
				values: fractionalPose,
			});
			f.editor.selection.setSelectedElements({ elements: [] });
			gate.release();
			await settled;
			expect(await pending).toMatchObject({
				status: "blocked",
				reason: "invalid-target",
			});
			expect(await f.session.snapshot()).toEqual(before);
			expect(historyLength(f)).toBe(0);
			expect(f.editor.command.canRedo()).toBe(true);
			expect(f.commands).toHaveLength(2);
		} finally {
			await f.dispose();
		}
	});

	test("a queued seek rejects the gesture without history or redo loss", async () => {
		const f = await openFixture();
		try {
			await seedRedo(f);
			const before = await f.session.snapshot();
			const { settled, gate } = await blockQueue(f);
			const pending = f.editor.timeline.commitPanoramaView({
				trackId: target.trackId,
				elementId: target.elementId,
				localTime: time(PLAYHEAD_TICKS),
				values: fractionalPose,
			});
			f.seek(PLAYHEAD_TICKS + 500);
			gate.release();
			await settled;
			expect(await pending).toMatchObject({
				status: "blocked",
				reason: "invalid-time",
			});
			expect(await f.session.snapshot()).toEqual(before);
			expect(historyLength(f)).toBe(0);
			expect(f.editor.command.canRedo()).toBe(true);
		} finally {
			await f.dispose();
		}
	});

	test("queued playback rejects the gesture instead of writing at a stale frame", async () => {
		const f = await openFixture();
		try {
			await seedRedo(f);
			const before = await f.session.snapshot();
			const { settled, gate } = await blockQueue(f);
			const pending = f.editor.timeline.commitPanoramaView({
				trackId: target.trackId,
				elementId: target.elementId,
				localTime: time(PLAYHEAD_TICKS),
				values: fractionalPose,
			});
			f.setPlaying(true);
			gate.release();
			await settled;
			expect(await pending).toMatchObject({
				status: "blocked",
				reason: "invalid-time",
			});
			expect(await f.session.snapshot()).toEqual(before);
			expect(historyLength(f)).toBe(0);
			expect(f.editor.command.canRedo()).toBe(true);
		} finally {
			await f.dispose();
		}
	});

	test("a target moved while queued is rechecked against the Session span", async () => {
		const f = await openFixture();
		let gate: Deferred | undefined;
		let pending: Promise<unknown> | undefined;
		try {
			gate = f.pauseNextSnapshot();
			pending = f.editor.timeline.commitPanoramaView({
				trackId: target.trackId,
				elementId: target.elementId,
				localTime: time(PLAYHEAD_TICKS),
				values: fractionalPose,
			});
			await Promise.race([
				gate.entered,
				pending.then(() => {
					throw new Error("Panorama commit bypassed the adapter snapshot");
				}),
			]);
			const move = parseTimelineEditCommand({
				kind: "timeline.move",
				commandId: "test-move-while-queued",
				expectedRevision: f.session.describe().revision.counter,
				sceneId: "scene-main",
				payload: {
					payloadVersion: 1,
					elementId: target.elementId,
					toTrackId: target.trackId,
					sourceTrackId: target.trackId,
					startTime: 50_000,
				},
			});
			if (!move) throw new Error("fixture move must parse");
			expect((await f.session.executeEdit(move)).status).toBe("applied");
			gate.release();
			expect(await pending).toMatchObject({
				status: "blocked",
				reason: "invalid-time",
			});
			const applied = f.active().tracks.main.elements[0];
			expect(applied.startTime).toBe(50_000);
			expect(historyLength(f)).toBe(0);
		} finally {
			gate?.release();
			if (pending) await pending.catch(() => undefined);
			await f.dispose();
		}
	});

	test("a target deleted while queued is reported as invalid rather than falling back to a base value", async () => {
		const f = await openFixture();
		let gate: Deferred | undefined;
		let pending: Promise<unknown> | undefined;
		try {
			gate = f.pauseNextSnapshot();
			pending = f.editor.timeline.commitPanoramaView({
				trackId: target.trackId,
				elementId: target.elementId,
				localTime: time(PLAYHEAD_TICKS),
				values: fractionalPose,
			});
			await Promise.race([
				gate.entered,
				pending.then(() => {
					throw new Error("Panorama commit bypassed the adapter snapshot");
				}),
			]);
			const remove = parseTimelineEditCommand({
				kind: "timeline.delete",
				commandId: "test-delete-while-queued",
				expectedRevision: f.session.describe().revision.counter,
				sceneId: "scene-main",
				payload: {
					payloadVersion: 1,
					elementId: target.elementId,
					sourceTrackId: target.trackId,
				},
			});
			if (!remove) throw new Error("fixture delete must parse");
			expect((await f.session.executeEdit(remove)).status).toBe("applied");
			gate.release();
			expect(await pending).toMatchObject({
				status: "blocked",
				reason: "invalid-target",
			});
			expect(f.active().tracks.main.elements).toHaveLength(0);
			expect(historyLength(f)).toBe(0);
		} finally {
			gate?.release();
			if (pending) await pending.catch(() => undefined);
			await f.dispose();
		}
	});

	test("selection changed before the Session snapshot dispatch rejects without history or redo loss", async () => {
		const f = await openFixture();
		let gate: Deferred | undefined;
		let pending: Promise<unknown> | undefined;
		try {
			await seedRedo(f);
			const before = await f.session.snapshot();
			gate = f.pauseNextSnapshot();
			pending = f.editor.timeline.commitPanoramaView({
				trackId: target.trackId,
				elementId: target.elementId,
				localTime: time(PLAYHEAD_TICKS),
				values: fractionalPose,
			});
			await gate.entered;
			f.editor.selection.setSelectedElements({ elements: [] });
			gate.release();
			expect(await pending).toMatchObject({
				status: "blocked",
				reason: "invalid-target",
			});
			expect(await f.session.snapshot()).toEqual(before);
			expect(historyLength(f)).toBe(0);
			expect(f.editor.command.canRedo()).toBe(true);
		} finally {
			gate?.release();
			if (pending) await pending.catch(() => undefined);
			await f.dispose();
		}
	});

	test("playhead moved before the Session snapshot dispatch rejects as stale time", async () => {
		const f = await openFixture();
		let gate: Deferred | undefined;
		let pending: Promise<unknown> | undefined;
		try {
			await seedRedo(f);
			const before = await f.session.snapshot();
			gate = f.pauseNextSnapshot();
			pending = f.editor.timeline.commitPanoramaView({
				trackId: target.trackId,
				elementId: target.elementId,
				localTime: time(PLAYHEAD_TICKS),
				values: fractionalPose,
			});
			await gate.entered;
			f.seek(PLAYHEAD_TICKS + 500);
			gate.release();
			expect(await pending).toMatchObject({
				status: "blocked",
				reason: "invalid-time",
			});
			expect(await f.session.snapshot()).toEqual(before);
			expect(historyLength(f)).toBe(0);
			expect(f.editor.command.canRedo()).toBe(true);
		} finally {
			gate?.release();
			if (pending) await pending.catch(() => undefined);
			await f.dispose();
		}
	});

	test("playback started before the Session snapshot dispatch rejects as stale time", async () => {
		const f = await openFixture();
		let gate: Deferred | undefined;
		let pending: Promise<unknown> | undefined;
		try {
			await seedRedo(f);
			const before = await f.session.snapshot();
			gate = f.pauseNextSnapshot();
			pending = f.editor.timeline.commitPanoramaView({
				trackId: target.trackId,
				elementId: target.elementId,
				localTime: time(PLAYHEAD_TICKS),
				values: fractionalPose,
			});
			await gate.entered;
			f.setPlaying(true);
			gate.release();
			expect(await pending).toMatchObject({
				status: "blocked",
				reason: "invalid-time",
			});
			expect(await f.session.snapshot()).toEqual(before);
			expect(historyLength(f)).toBe(0);
			expect(f.editor.command.canRedo()).toBe(true);
		} finally {
			gate?.release();
			if (pending) await pending.catch(() => undefined);
			await f.dispose();
		}
	});

	test("a target moved in the Session while the snapshot is pending is rechecked from that snapshot", async () => {
		const f = await openFixture();
		let gate: Deferred | undefined;
		let pending: Promise<unknown> | undefined;
		try {
			gate = f.pauseNextSnapshot();
			pending = f.editor.timeline.commitPanoramaView({
				trackId: target.trackId,
				elementId: target.elementId,
				localTime: time(PLAYHEAD_TICKS),
				values: fractionalPose,
			});
			await gate.entered;
			const move = parseTimelineEditCommand({
				kind: "timeline.move",
				commandId: "test-move-panorama-target",
				expectedRevision: f.session.describe().revision.counter,
				sceneId: "scene-main",
				payload: {
					payloadVersion: 1,
					elementId: target.elementId,
					toTrackId: target.trackId,
					sourceTrackId: target.trackId,
					startTime: 50_000,
				},
			});
			if (!move) throw new Error("fixture move must parse");
			expect((await f.session.executeEdit(move)).status).toBe("applied");
			gate.release();
			expect(await pending).toMatchObject({
				status: "blocked",
				reason: "invalid-time",
			});
			expect(historyLength(f)).toBe(0);
		} finally {
			gate?.release();
			if (pending) await pending.catch(() => undefined);
			await f.dispose();
		}
	});

	test("an initial no-op still awaits the adapter snapshot and commits the updated pose", async () => {
		const f = await openFixture();
		let gate: Deferred | undefined;
		let pending: Promise<unknown> | undefined;
		try {
			gate = f.pauseNextSnapshot();
			pending = f.editor.timeline.commitPanoramaView({
				trackId: target.trackId,
				elementId: target.elementId,
				localTime: time(PLAYHEAD_TICKS),
				values: { pan: 0, tilt: 10, roll: 0 },
			});
			await Promise.race([
				gate.entered,
				pending.then(() => {
					throw new Error("Panorama commit bypassed the adapter snapshot");
				}),
			]);
			const setPan = parseTimelineEditCommand({
				kind: "timeline.set-params",
				commandId: "test-change-pan-before-snapshot",
				expectedRevision: f.session.describe().revision.counter,
				sceneId: "scene-main",
				payload: {
					payloadVersion: 1,
					elementId: target.elementId,
					sourceTrackId: target.trackId,
					mode: "merge",
					params: { "panorama.pan": 10 },
				},
			});
			if (!setPan) throw new Error("fixture params edit must parse");
			expect((await f.session.executeEdit(setPan)).status).toBe("applied");
			gate.release();
			expect(await pending).toMatchObject({
				status: "committed",
				changedAxes: ["pan"],
				keyframedAxes: [],
				staticAxes: ["pan"],
			});
			expect(f.active().tracks.main.elements[0].params["panorama.pan"]).toBe(0);
			expect(historyLength(f)).toBe(1);
		} finally {
			gate?.release();
			if (pending) await pending.catch(() => undefined);
			await f.dispose();
		}
	});

	test("an initially movement-blocked pose commits after the movement is removed before the snapshot", async () => {
		const movement = {
			id: "movement-a",
			presetId: "stored-preset",
			label: "Stored camera",
			startTime: 12_000,
			duration: 24_000,
			curveStart: 0,
			curveEnd: 1,
			channels: {
				"panorama.pan": [
					{ time: 0, value: 10 },
					{ time: 1, value: 40 },
				],
			},
			params: {},
		};
		const tracks = sceneFixture({
			params: {
				"panorama.pan": 720,
				"panorama.tilt": 0,
				"panorama.roll": 0,
			},
			movements: [movement] as never,
		}).tracks;
		const f = await openFixture({ tracks });
		let gate: Deferred | undefined;
		let pending: Promise<unknown> | undefined;
		try {
			gate = f.pauseNextSnapshot();
			pending = f.editor.timeline.commitPanoramaView({
				trackId: target.trackId,
				elementId: target.elementId,
				localTime: time(PLAYHEAD_TICKS),
				values: { pan: 0, tilt: 0, roll: 0 },
			});
			await Promise.race([
				gate.entered,
				pending.then(() => {
					throw new Error("Panorama commit bypassed the adapter snapshot");
				}),
			]);
			const removeMovement = parseTimelineEditCommand({
				kind: "timeline.edit-movement",
				commandId: "test-remove-movement-before-snapshot",
				expectedRevision: f.session.describe().revision.counter,
				sceneId: "scene-main",
				payload: {
					payloadVersion: 1,
					sourceTrackId: target.trackId,
					elementId: target.elementId,
					action: "remove",
					movementId: movement.id,
				},
			});
			if (!removeMovement)
				throw new Error("fixture movement remove must parse");
			expect((await f.session.executeEdit(removeMovement)).status).toBe(
				"applied",
			);
			gate.release();
			expect(await pending).toMatchObject({
				status: "committed",
				changedAxes: ["pan"],
				keyframedAxes: [],
				staticAxes: ["pan"],
			});
			const applied = f.active().tracks.main.elements[0];
			expect(applied.params["panorama.pan"]).toBe(0);
			expect(applied).not.toHaveProperty("movements");
			expect(historyLength(f)).toBe(1);
		} finally {
			gate?.release();
			if (pending) await pending.catch(() => undefined);
			await f.dispose();
		}
	});

	test("an unchanged pose is a no-op that preserves redo", async () => {
		const f = await openFixture();
		try {
			await seedRedo(f);
			const before = await f.session.snapshot();
			const result = await f.editor.timeline.commitPanoramaView({
				trackId: target.trackId,
				elementId: target.elementId,
				localTime: time(PLAYHEAD_TICKS),
				values: { pan: 0, tilt: 10, roll: 0 },
			});
			expect(result).toEqual({ status: "noop", reason: "no-change" });
			expect(f.commands).toHaveLength(1);
			expect(await f.session.snapshot()).toEqual(before);
			expect(historyLength(f)).toBe(0);
			expect(f.editor.command.canRedo()).toBe(true);
		} finally {
			await f.dispose();
		}
	});

	test("coupled spherical zoom pairs distortion keyframes when only FOV is keyframed and preserves >720° rotation", async () => {
		const { readPanoramaFromParams } = await import(
			"@rimecut/plugin-panorama/runtime"
		);
		const { sphereCameraMetrics } = await import("rimecut-wasm");
		const { resolveMovementParam } = await import("@/lib/movement/evaluator");
		const f = await openFixture();
		try {
			// Author an initial FOV keyframe at t=0 (142.4°, base distortion 0.6) without keyframing distortion.
			await f.editor.timeline.upsertKeyframes({
				keyframes: [
					{
						trackId: target.trackId,
						elementId: target.elementId,
						propertyPath: "panorama.fov",
						time: time(0),
						value: 142.39687295379153,
					},
				],
			});
			// Zoom out to Little Planet at PLAYHEAD_TICKS (coupled fov + distortion batch, as sent by wheel/zoom buttons).
			await f.editor.timeline.editAnimationIntents({
				edits: [
					{
						kind: "animation",
						action: "property-value",
						trackId: target.trackId,
						elementId: target.elementId,
						propertyPath: "panorama.fov",
						capturedTime: PLAYHEAD_TICKS,
						value: 311.26221411633003,
						precision: "continuous",
					},
					{
						kind: "animation",
						action: "property-value",
						trackId: target.trackId,
						elementId: target.elementId,
						propertyPath: "panorama.distortion",
						capturedTime: PLAYHEAD_TICKS,
						value: 1,
						precision: "continuous",
					},
				],
			});
			// Add >720° pan keyframes across the clip.
			await f.editor.timeline.upsertKeyframes({
				keyframes: [
					{
						trackId: target.trackId,
						elementId: target.elementId,
						propertyPath: "panorama.pan",
						time: time(0),
						value: 0,
					},
					{
						trackId: target.trackId,
						elementId: target.elementId,
						propertyPath: "panorama.pan",
						time: time(PLAYHEAD_TICKS),
						value: 960,
					},
				],
			});

			const applied = f.active().tracks.main.elements[0];
			// Static params remain a valid spherical pair on disk for project reopen.
			expect(() =>
				readPanoramaFromParams({
					params: applied.params,
					isPanoramic: true,
				}),
			).not.toThrow();

			// Every interpolated sample across the zoom + >720° pan remains inside the reachable sphere domain.
			const animations = applied.animations as
				| Record<string, unknown>
				| undefined;
			for (let step = 0; step <= 10; step++) {
				const tick = Math.round((PLAYHEAD_TICKS * step) / 10);
				const fov = resolveMovementParam({
					animations,
					propertyPath: "panorama.fov",
					localTime: tick,
					fallbackValue: Number(
						applied.params["panorama.fov"] ?? 142.39687295379153,
					),
				});
				const distortion = resolveMovementParam({
					animations,
					propertyPath: "panorama.distortion",
					localTime: tick,
					fallbackValue: Number(applied.params["panorama.distortion"] ?? 0.6),
				});
				const pan = resolveMovementParam({
					animations,
					propertyPath: "panorama.pan",
					localTime: tick,
					fallbackValue: 0,
				});
				expect(() =>
					sphereCameraMetrics(fov, distortion, 16 / 9),
				).not.toThrow();
				if (step === 10) expect(pan).toBeCloseTo(960, 8);
			}
		} finally {
			await f.dispose();
		}
	});
});
