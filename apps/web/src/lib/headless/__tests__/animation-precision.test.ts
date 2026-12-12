/**
 * Numeric precision contract for the headless animation descriptor.
 *
 * The canvas pose path opts into `value.precision: "continuous"` so the
 * fractional f64 produced by the drag solver survives a `property-value`
 * write. The default panel/tool descriptor keeps its required `step` and the
 * existing snapping behaviour. These tests run the real TimelineManager
 * against a real WASM-backed HeadlessSession.
 */
import { describe, expect, test } from "bun:test";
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
import {
	createHeadlessProjectAdapter,
	type HeadlessProjectAdapter,
} from "@/core/managers/headless-project-adapter";
import { ScenesManager } from "@/core/managers/scenes-manager";
import { SelectionManager } from "@/core/managers/selection-manager";
import { TimelineManager } from "@/core/managers/timeline-manager";
import { buildAnimationDescriptor } from "@/lib/headless/animation-intents";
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
const PAN_EXACT = 91.24999999999676;
const TILT_EXACT = 89.18842787498681;

elementParamRegistry.register("video", [
	...elementParamRegistry.get("video"),
	...(panoramaElementParams as ElementParamDefinition[]),
	{
		key: "plugin.visible",
		label: "plugin.visible",
		type: "boolean",
		default: true,
	},
] as ElementParamDefinition[]);
invalidateKeyframableParamCache();

type RawElement = Record<string, unknown> & {
	id: string;
	params: Record<string, unknown>;
	startTime: number;
	duration: number;
	animations?: Record<string, { keys: Array<Record<string, unknown>> }>;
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
		projectId: "prj-precision",
		schemaVersion: 2,
		revision: { counter: 0, hash: HASH64 },
		metadata: {
			title: "precision",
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

interface Fixture {
	editor: EditorCore;
	session: HeadlessSession;
	adapter: HeadlessProjectAdapter;
	commands: TimelineEditCommand[];
	active: () => RawScene;
	dispose: () => Promise<void>;
}

async function openFixture({
	tracks = sceneFixture().tracks,
}: {
	tracks?: SceneTracks;
} = {}): Promise<Fixture> {
	const document = documentFixture(tracks);
	const commands: TimelineEditCommand[] = [];
	const session = await createInMemoryEngine({
		editExecutor: async (draft, command) => {
			commands.push(structuredClone(command));
			const outcome = JSON.parse(
				executeTimelineEditJson(JSON.stringify(draft), JSON.stringify(command)),
			) as EditOutcome;
			return outcome;
		},
	}).openSession({ document });
	const adapter = createHeadlessProjectAdapter(session);
	const playhead = time(PLAYHEAD_TICKS);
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
			getIsPlaying: () => false,
			seek: () => undefined,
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
		active: () =>
			JSON.parse(JSON.stringify(editor.scenes.getActiveScene())) as RawScene,
		dispose: async () => {
			editor.scenes.attachHeadlessSession(null);
			await session.dispose();
		},
	};
}

function firstAnimationOperation(command: TimelineEditCommand) {
	const payload = command.payload as {
		operations?: Array<{
			kind: string;
			payload: Record<string, unknown>;
		}>;
	};
	const operation = payload.operations?.[0];
	if (!operation) throw new Error("missing timeline batch operation");
	return operation as {
		kind: string;
		payload: Record<string, unknown> & {
			descriptor: { value: Record<string, unknown> };
		};
	};
}

describe("animation descriptor numeric precision", () => {
	test("default descriptor keeps the required step and no precision hint", () => {
		const descriptor = buildAnimationDescriptor({
			element: panoramaElement(),
			propertyPath: "panorama.pan",
		});
		expect(descriptor?.value).toEqual({
			type: "number",
			defaultValue: 0,
			step: 1,
		});
		expect(descriptor?.value).not.toHaveProperty("precision");
	});

	test("continuous precision only decorates the opt-in numeric descriptor", () => {
		const element = panoramaElement();
		const panel = buildAnimationDescriptor({
			element,
			propertyPath: "panorama.pan",
		});
		const continuous = buildAnimationDescriptor({
			element,
			propertyPath: "panorama.pan",
			precision: "continuous",
		});
		if (
			!continuous ||
			continuous.value.type !== "number" ||
			!panel ||
			!panel.value ||
			panel.value.type !== "number"
		)
			throw new Error("Expected numeric panorama descriptors");
		expect(continuous.value).toEqual({
			...panel.value,
			precision: "continuous",
		});
		const boolean = buildAnimationDescriptor({
			element,
			propertyPath: "plugin.visible",
		});
		const booleanContinuous = buildAnimationDescriptor({
			element,
			propertyPath: "plugin.visible",
			precision: "continuous",
		});
		if (!boolean || !boolean.value || boolean.value.type !== "boolean")
			throw new Error("Expected boolean descriptor");
		if (!booleanContinuous || booleanContinuous.value.type !== "boolean")
			throw new Error("Expected boolean descriptor");
		expect(booleanContinuous.value).toEqual(boolean?.value);
	});

	test("intent precision reaches the wire descriptor for a mixed base/keyframe batch", async () => {
		const tiltChannel = {
			keys: [
				{
					id: "tilt-key",
					time: PLAYHEAD_TICKS,
					value: 10,
					segmentToNext: "bezier",
					tangentMode: "aligned",
				},
			],
			extrapolation: { before: "hold", after: "hold" },
		};
		const fovChannel = {
			keys: [
				{
					id: "fov-key",
					time: PLAYHEAD_TICKS,
					value: 100,
					segmentToNext: "step",
					tangentMode: "flat",
				},
			],
			extrapolation: { before: "hold", after: "hold" },
		};
		const tracks = sceneFixture({
			params: {
				"panorama.pan": 0,
				"panorama.tilt": 10,
				"panorama.roll": 0,
				"panorama.fov": 100,
			},
			animations: {
				"panorama.tilt": tiltChannel,
				"panorama.fov": fovChannel,
			} as never,
		}).tracks;
		const f = await openFixture({ tracks });
		try {
			const before = await f.session.snapshot();
			await f.editor.timeline.editAnimationIntents({
				edits: [
					{
						kind: "animation",
						action: "property-value",
						trackId: target.trackId,
						elementId: target.elementId,
						propertyPath: "panorama.pan",
						capturedTime: PLAYHEAD_TICKS,
						value: PAN_EXACT,
						keyframeId: "pan-static",
						precision: "continuous",
					},
					{
						kind: "animation",
						action: "property-value",
						trackId: target.trackId,
						elementId: target.elementId,
						propertyPath: "panorama.tilt",
						capturedTime: PLAYHEAD_TICKS,
						value: TILT_EXACT,
						keyframeId: "tilt-key",
						precision: "continuous",
					},
					{
						kind: "animation",
						action: "property-value",
						trackId: target.trackId,
						elementId: target.elementId,
						propertyPath: "panorama.fov",
						capturedTime: PLAYHEAD_TICKS,
						value: 105.5,
						keyframeId: "fov-key",
						precision: "continuous",
					},
				],
			});
			expect(f.commands).toHaveLength(1);
			const operation = firstAnimationOperation(f.commands[0]);
			expect(operation.kind).toBe("timeline.edit-animation");
			expect(operation.payload.descriptor.value).toEqual({
				type: "number",
				defaultValue: 0,
				step: 1,
				precision: "continuous",
			});
			const applied = f.active().tracks.main.elements[0];
			expect(applied.params["panorama.pan"]).toBe(PAN_EXACT);
			expect(applied.animations?.["panorama.tilt"]?.keys[0]).toMatchObject({
				id: "tilt-key",
				time: PLAYHEAD_TICKS,
				value: TILT_EXACT,
				segmentToNext: "bezier",
				tangentMode: "aligned",
			});
			expect(applied.animations?.["panorama.fov"]?.keys[0]).toMatchObject({
				id: "fov-key",
				time: PLAYHEAD_TICKS,
				value: 105.5,
				segmentToNext: "step",
				tangentMode: "flat",
			});
			expect(f.editor.command.historyLength).toBe(1);
			const appliedSnapshot = await f.session.snapshot();
			await f.editor.command.undo();
			const restored = await f.session.snapshot();
			expect(restored).toEqual({ ...before, revision: restored.revision });
			expect(restored.revision.counter).toBe(
				appliedSnapshot.revision.counter + 1,
			);
			expect(f.editor.command.historyLength).toBe(0);
			expect(f.editor.command.canRedo()).toBe(true);
			await f.editor.command.redo();
			const redone = await f.session.snapshot();
			expect(redone).toEqual({ ...appliedSnapshot, revision: redone.revision });
			expect(redone.revision.counter).toBe(restored.revision.counter + 1);
			expect(f.editor.command.historyLength).toBe(1);
		} finally {
			await f.dispose();
		}
	});

	test("without the precision hint the same intent keeps step snapping", async () => {
		const f = await openFixture();
		try {
			await f.editor.timeline.editAnimationIntents({
				edits: [
					{
						kind: "animation",
						action: "property-value",
						trackId: target.trackId,
						elementId: target.elementId,
						propertyPath: "panorama.pan",
						capturedTime: PLAYHEAD_TICKS,
						value: PAN_EXACT,
						keyframeId: "panel-static",
					},
				],
			});
			const operation = firstAnimationOperation(f.commands[0]);
			expect(operation.payload.descriptor.value).toEqual({
				type: "number",
				defaultValue: 0,
				step: 1,
			});
			expect(f.active().tracks.main.elements[0].params["panorama.pan"]).toBe(
				91,
			);
		} finally {
			await f.dispose();
		}
	});
});
