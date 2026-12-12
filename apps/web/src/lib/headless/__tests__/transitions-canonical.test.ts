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
import {
	createHeadlessProjectAdapter,
	withHeadlessCommandCapture,
	type HeadlessProjectAdapter,
} from "@/core/managers/headless-project-adapter";
import { ScenesManager } from "@/core/managers/scenes-manager";
import { SelectionManager } from "@/core/managers/selection-manager";
import { TimelineManager } from "@/core/managers/timeline-manager";
import type { TransitionEditResult } from "@/core/managers/transition-intent";
import {
	createToolContext,
	withToolCommandOrigin,
} from "@/lib/ai/tools/tool-context";
import { createAddTransitionTool } from "@/lib/ai/tools/transition/add-transition";
import { createRemoveTransitionTool } from "@/lib/ai/tools/transition/remove-transition";
import { createSetTransitionDurationTool } from "@/lib/ai/tools/transition/set-transition-duration";
import type { TransitionParams } from "@/core/managers/transition-intent";
import type { TScene, TimelineElement, TimelineTrack } from "@/lib/timeline";
import { registerDefaultTransitions } from "@/lib/transitions";
import { mediaTime } from "@/lib/wasm";
import seed from "../../../../../../packages/api/__tests__/fixtures/timeline-edit-conformance.golden.json";
import golden from "../../../../../../packages/api/__tests__/fixtures/timeline-scene.golden.json";

type Json = Record<string, unknown>;
type Element = Json & {
	id: string;
	type: string;
	startTime: number;
	duration: number;
};
type Transition = Json & {
	id: string;
	type: string;
	duration: number;
	elementAId: string;
	elementBId: string;
	params?: Json;
	enabled?: boolean;
};
type Track = Json & {
	id: string;
	type: string;
	elements: Element[];
	transitions?: Transition[];
};
type Scene = Json & {
	id: string;
	tracks: { main: Track; overlay: Track[]; audio: Track[] };
};
interface Fixture {
	editor: EditorCore;
	session: HeadlessSession;
	adapter: HeadlessProjectAdapter;
	commands: TimelineEditCommand[];
	outcomes: EditOutcome[];
	active: () => Scene;
	seek: (ticks: number) => void;
	dispose: () => Promise<void>;
}
interface AutomaticInput {
	transitionType: string;
	duration: number;
	selection: { trackId: string; elementId: string }[];
	playheadTime: number;
	existingPolicy: "change-type" | "reject-different";
}
const target = {
	mode: "exact",
	sourceTrackId: "source-main",
	transitionId: "existing",
} as const;
// Independent fixed host-default oracle, not buildDefaultParamValues/domain output.
const burnDefaults = { colorX: 3, colorY: 0.9, colorZ: 0.4 };

function channel(): Json {
	return {
		keys: [{ id: "key", time: 10, value: 0.4, keyOpaque: [null, true] }],
		extrapolation: { before: "hold", after: "hold" },
		channelOpaque: { retained: "animation" },
	};
}

function clip(id: string, startTime: number, duration = 120000): Element {
	return {
		id,
		type: "video",
		name: id,
		mediaId: `media-${id}`,
		startTime,
		duration,
		trimStart: 17,
		trimEnd: 31,
		sourceDuration: 1000000,
		params: { opacity: 0.6, volume: -3, nested: { retained: [1, null] } },
		hidden: false,
		retime: { speed: 1.25, preservePitch: true, retimeOpaque: [1, 2] },
		effects: [
			{
				id: "fx",
				type: "effect-brightness",
				enabled: true,
				params: { bright: 0.2 },
				effectOpaque: true,
			},
		],
		masks: [
			{
				id: "mask",
				type: "rectangle",
				params: { width: 0.5, height: 0.4 },
				maskOpaque: true,
			},
		],
		animations: {
			opacity: channel(),
			"transitions.existing.params.colorX": channel(),
			"effects.fx.bright": channel(),
		},
		elementOpaque: { retained: [id, { nested: null }] },
	};
}

function transition(
	id = "existing",
	fields: Partial<Transition> = {},
): Transition {
	return {
		id,
		type: "transition-fade",
		duration: 48000,
		enabled: false,
		elementAId: "a",
		elementBId: "b",
		params: { old: 9, nested: { retained: [null, true, "opaque"] } },
		transitionOpaque: { retained: [1, { future: true }] },
		animations: { "params.old": channel() },
		...fields,
	};
}

function scene(document: ProjectDocument, id = "linked"): Scene {
	const ref = document.scenes.find((entry) => entry.sceneId === id);
	if (!ref) throw new Error(`missing scene ${id}`);
	const payload = ref.payload as Json;
	return (payload.scenePayload ?? payload) as Scene;
}

function documentFixture(change?: (source: Scene) => void): ProjectDocument {
	const base = structuredClone(seed.seed) as unknown as ProjectDocument;
	const source = structuredClone(golden.scene) as unknown as Scene;
	Object.assign(source, {
		id: "linked",
		name: "Transition source",
		isMain: false,
		order: 1,
		sceneOpaque: { retained: [1, true] },
	});
	const gauge = {
		id: "gauge",
		type: "gauge",
		name: "Speed",
		gaugeId: "speed",
		bindings: { value: "speed", unit: "km/h" },
		startTime: 0,
		duration: 360000,
		trimStart: 0,
		trimEnd: 0,
		params: { min: 0, max: 200, label: "Speed" },
		effects: [],
		masks: [],
		gaugeOpaque: { retained: [true, { nested: [1, 2] }] },
	} as Element;
	source.tracks = {
		main: {
			id: "source-main",
			type: "video",
			name: "Main",
			hidden: false,
			muted: false,
			trackOpaque: { retained: true },
			elements: [clip("c", 240000), clip("a", 0), clip("b", 120000)],
			transitions: [transition()],
		},
		overlay: [
			{
				id: "graphics",
				type: "graphic",
				name: "Gauges",
				hidden: false,
				elements: [gauge],
				trackOpaque: { gauge: true },
			},
			{
				id: "overlay-one",
				type: "video",
				name: "Overlay 1",
				hidden: true,
				muted: true,
				elements: [clip("oa", 0, 60000), clip("ob", 60000, 60000)],
				transitions: [
					transition("existing", {
						elementAId: "oa",
						elementBId: "ob",
						params: { overlay: true },
					}),
				],
				overlayOpaque: [1, null],
			},
			{
				id: "overlay-two",
				type: "video",
				name: "Overlay 2",
				hidden: false,
				muted: false,
				elements: [clip("pa", 0), clip("pb", 120000)],
				transitions: [],
				overlayOpaque: [2, null],
			},
		],
		audio: [
			{
				id: "audio-track",
				type: "audio",
				name: "Audio",
				muted: false,
				elements: [
					{
						...clip("audio", 0),
						type: "audio",
						params: { volume: -4 },
						audioOpaque: true,
					},
				],
			},
		],
	};
	(source.tracks as unknown as Json).containerOpaque = {
		retained: ["tracks", true],
	};
	change?.(source);
	const main = structuredClone(source);
	Object.assign(main, {
		id: "main",
		name: "Main",
		isMain: true,
		order: 0,
		sceneOpaque: { retained: "main" },
	});
	main.tracks = {
		main: {
			id: "main-track",
			type: "video",
			name: "Main",
			hidden: false,
			muted: false,
			elements: [
				{
					id: "linked-template",
					type: "template-clip",
					name: "Linked source",
					startTime: 0,
					duration: 360000,
					trimStart: 0,
					trimEnd: 0,
					params: { opacity: 0.9 },
					templateId: "linked",
					templateScene: structuredClone(source),
					mediaOverrides: {},
					templateOpaque: { retained: [1, 2] },
				} as Element,
				{ ...gauge, id: "main-gauge" },
			],
		},
		overlay: [],
		audio: [],
	};
	return {
		...base,
		currentSceneId: "linked",
		revision: { counter: 0, hash: "0".repeat(64) },
		scenes: [main, source].map((value) => ({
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

async function openFixture(document = documentFixture()): Promise<Fixture> {
	registerDefaultTransitions();
	const commands: TimelineEditCommand[] = [];
	const outcomes: EditOutcome[] = [];
	const session = await createInMemoryEngine({
		editExecutor: async (draft, command) => {
			commands.push(structuredClone(command));
			// This is the actual public WASM executor, not a mock/forwarding echo.
			const outcome = JSON.parse(
				executeTimelineEditJson(JSON.stringify(draft), JSON.stringify(command)),
			) as EditOutcome;
			outcomes.push(outcome);
			return outcome;
		},
	}).openSession({ document });
	const adapter = createHeadlessProjectAdapter(session);
	let playhead = mediaTime({ ticks: 120000 });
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
		playback: { getCurrentTime: () => playhead },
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
		seek: (ticks: number) => {
			playhead = mediaTime({ ticks });
		},
		dispose: async () => {
			editor.scenes.attachHeadlessSession(null);
			await session.dispose();
		},
	};
}

function tools(f: Fixture) {
	const context = createToolContext(() => f.editor);
	// ToolContext's host ID resolver normally consults the global UI singleton.
	// Bind only that host input adapter to this real editor; edits still run via Session/WASM.
	context.resolve.element = (query) => {
		const tracks = f.active().tracks;
		for (const track of [tracks.main, ...tracks.overlay, ...tracks.audio]) {
			const found = track.elements.find((entry) => entry.id === query);
			if (found)
				return {
					element: found as unknown as TimelineElement,
					track: track as unknown as TimelineTrack,
				};
		}
		return null;
	};
	return {
		add: createAddTransitionTool(context),
		remove: createRemoveTransitionTool(context),
		duration: createSetTransitionDurationTool(context),
	};
}

function edit(id: string, action: string, fields: Json): TimelineEditCommand {
	return {
		kind: "timeline.edit-transition",
		commandId: id,
		expectedRevision: 0,
		sceneId: "linked",
		payload: { payloadVersion: 1, action, ...fields },
	} as unknown as TimelineEditCommand;
}

async function apply(
	f: { session: HeadlessSession },
	command: TimelineEditCommand,
) {
	return f.session.executeEdit({
		...command,
		expectedRevision: f.session.describe().revision.counter,
	});
}

function exact(transitionId: string, sourceTrackId = "source-main") {
	return { mode: "exact", sourceTrackId, transitionId } as const;
}

function expectRawScenes(
	before: ProjectDocument,
	after: ProjectDocument,
	expected: Scene,
) {
	const main = structuredClone(scene(before, "main"));
	main.tracks.main.elements[0].templateScene = structuredClone(expected);
	expect(scene(after)).toEqual(expected);
	expect(scene(after, "main")).toEqual(main);
	for (const ref of after.scenes) {
		expect((ref.payload as Json).wrapperOpaque).toEqual(
			(
				before.scenes.find((entry) => entry.sceneId === ref.sceneId)
					?.payload as Json
			).wrapperOpaque,
		);
	}
}

function deferAdapter(f: Fixture) {
	const original = f.adapter.executeTimelineEdit.bind(f.adapter);
	let entered = () => {};
	let release = () => {};
	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	f.adapter.executeTimelineEdit = async (command, binding) => {
		entered();
		await gate;
		return original(command, binding);
	};
	return { started, release: () => release() };
}

function automatic(f: Fixture, fields: Partial<AutomaticInput> = {}) {
	return f.editor.timeline.applyTransition({
		transitionType: "transition-burn",
		duration: 72000,
		selection: [],
		playheadTime: 120000,
		existingPolicy: "change-type",
		...fields,
	});
}

async function expectManagerEdit(
	f: Fixture,
	operation: () => Promise<unknown>,
	change: (expected: Scene) => void,
) {
	const before = await f.session.snapshot();
	const expected = structuredClone(scene(before));
	change(expected);
	const result = await operation();
	expect(result).toMatchObject({ status: "applied" });
	const after = await f.session.snapshot();
	expect(after.revision.counter).toBe(before.revision.counter + 1);
	expectRawScenes(before, after, expected);
	return { before, after, expected };
}

test("explicit add publishes one complete linked document/history revision and stable IDs survive undo redo and reopen", async () => {
	const f = await openFixture();
	const patches: unknown[] = [];
	const unsubscribe = f.adapter.subscribeScenePatches((patch) => {
		patches.push(patch);
	});
	try {
		f.editor.selection.setSelectedElements({
			elements: [{ trackId: "graphics", elementId: "gauge" }],
		});
		const selected = f.editor.selection.getSnapshot();
		const before = await f.session.snapshot();
		expect(
			await f.editor.timeline.addTransition({
				sourceTrackId: "source-main",
				elementAId: "a",
				elementBId: "c",
				transitionType: "transition-burn",
				duration: 24000,
			}),
		).toMatchObject({ status: "applied" });
		const after = await f.session.snapshot();
		const added = scene(after).tracks.main.transitions!.at(-1)!;
		expect(added.id).not.toBe("");
		const expected = structuredClone(scene(before));
		expected.tracks.main.transitions!.push({
			id: added.id,
			type: "transition-burn",
			duration: 24000,
			elementAId: "a",
			elementBId: "c",
			enabled: true,
			params: burnDefaults,
		});
		expectRawScenes(before, after, expected);
		expect(after.revision.counter).toBe(1);
		expect(f.editor.command.historyLength).toBe(1);
		expect(f.commands).toHaveLength(1);
		expect(f.commands[0]).toMatchObject({
			kind: "timeline.edit-transition",
			payload: { action: "add", transitionId: added.id, params: burnDefaults },
		});
		expect(patches).toHaveLength(1);
		const expectedMain = structuredClone(scene(before, "main"));
		expectedMain.tracks.main.elements[0].templateScene =
			structuredClone(expected);
		expect(JSON.parse(JSON.stringify(patches[0]))).toEqual({
			kind: "document",
			scenes: [expectedMain, expected],
		});
		expect(f.editor.selection.getSnapshot()).toEqual(selected);
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		await f.editor.command.redo();
		expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
		expect(f.commands).toHaveLength(1);
		const saved = JSON.parse(
			JSON.stringify(await f.session.snapshot()),
		) as ProjectDocument;
		const reopened = await openFixture(saved);
		try {
			expect(await reopened.session.snapshot()).toEqual(saved);
			expect(
				scene(await reopened.session.snapshot()).tracks.main.transitions!.at(
					-1,
				)!.id,
			).toBe(added.id);
		} finally {
			await reopened.dispose();
		}
	} finally {
		unsubscribe();
		await f.dispose();
	}
});

test("automatic apply uses only the first selected reference and stable chronological neighbors without reordering storage", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		expect(
			await automatic(f, {
				selection: [
					{ trackId: "source-main", elementId: "b" },
					{ trackId: "overlay-one", elementId: "oa" },
				],
			}),
		).toMatchObject({ status: "applied" });
		const after = await f.session.snapshot();
		const id = scene(after).tracks.main.transitions!.at(-1)!.id;
		const expected = structuredClone(scene(before));
		expected.tracks.main.transitions!.push({
			id,
			type: "transition-burn",
			duration: 72000,
			params: burnDefaults,
			enabled: true,
			elementAId: "b",
			elementBId: "c",
		});
		expectRawScenes(before, after, expected);
		expect(f.commands[0]).toMatchObject({
			payload: { action: "apply", transitionId: id },
		});
	} finally {
		await f.dispose();
	}
});

test("automatic last selection uses its previous neighbor", async () => {
	const f = await openFixture();
	try {
		expect(
			await automatic(f, {
				selection: [{ trackId: "source-main", elementId: "c" }],
			}),
		).toMatchObject({ status: "applied" });
		const after = await f.session.snapshot();
		expect(scene(after).tracks.main.transitions!.at(-1)).toMatchObject({
			elementAId: "b",
			elementBId: "c",
		});
		expect(scene(after).tracks.main.elements.map((entry) => entry.id)).toEqual([
			"c",
			"a",
			"b",
		]);
	} finally {
		await f.dispose();
	}
});

test("invalid first selection falls back to the playhead rather than considering a later selected reference", async () => {
	const f = await openFixture();
	try {
		expect(
			await automatic(f, {
				selection: [
					{ trackId: "missing", elementId: "a" },
					{ trackId: "overlay-two", elementId: "pa" },
				],
				playheadTime: 240000,
			}),
		).toMatchObject({ status: "applied" });
		expect(
			scene(await f.session.snapshot()).tracks.main.transitions!.at(-1),
		).toMatchObject({ elementAId: "b", elementBId: "c" });
		expect(f.commands[0]).toMatchObject({
			payload: {
				action: "apply",
				selection: [
					{ trackId: "missing", elementId: "a" },
					{ trackId: "overlay-two", elementId: "pa" },
				],
			},
		});
	} finally {
		await f.dispose();
	}
});

test("fallback ties keep first main-track pair for sorted and unsorted storage and equal-start sorting is stable", async () => {
	for (const equalStarts of [false, true]) {
		const f = await openFixture(
			documentFixture((source) => {
				source.tracks.main.elements = equalStarts
					? [clip("b", 0), clip("a", 0), clip("c", 240000)]
					: [clip("a", 0), clip("b", 120000), clip("c", 240000)];
				source.tracks.main.transitions = [];
			}),
		);
		try {
			const before = await f.session.snapshot();
			expect(
				await automatic(f, { playheadTime: equalStarts ? 120000 : 180000 }),
			).toMatchObject({ status: "applied" });
			const after = await f.session.snapshot();
			expect(scene(after).tracks.main.transitions![0]).toMatchObject({
				elementAId: equalStarts ? "b" : "a",
				elementBId: equalStarts ? "a" : "b",
			});
			expect(scene(after).tracks.main.elements).toEqual(
				scene(before).tracks.main.elements,
			);
			expect(scene(after).tracks.overlay).toEqual(scene(before).tracks.overlay);
		} finally {
			await f.dispose();
		}
	}
});

test("automatic candidates never bridge unsupported elements and no-pair is a canonical atomic rejection", async () => {
	const f = await openFixture(
		documentFixture((source) => {
			source.tracks.main.elements = [
				clip("a", 0),
				{ ...clip("unsupported", 120000), type: "gauge" },
				clip("b", 240000),
			];
			source.tracks.main.transitions = [];
			source.tracks.overlay = [];
		}),
	);
	try {
		const before = await f.session.snapshot();
		expect(
			await automatic(f, {
				selection: [{ trackId: "source-main", elementId: "a" }],
			}),
		).toMatchObject({
			status: "failed",
			error: {
				code: "project-command-rejected",
				message: "transition pair not found",
				detail: { reason: "element-not-found" },
			},
		});
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.editor.command.historyLength).toBe(0);
	} finally {
		await f.dispose();
	}
});

test("UI apply changes only first existing ordered pair type and complete defaults preserving duration ID and raw metadata", async () => {
	const f = await openFixture(
		documentFixture((source) => {
			source.tracks.main.transitions!.push(transition("second-pair"));
		}),
	);
	try {
		await expectManagerEdit(
			f,
			() => automatic(f),
			(expected) => {
				expected.tracks.main.transitions![0].type = "transition-burn";
				expected.tracks.main.transitions![0].params = burnDefaults;
			},
		);
		expect(f.editor.command.historyLength).toBe(1);
	} finally {
		await f.dispose();
	}
});

test("actual AI automatic add preserves fuzzy input messages and rejects existing different type without bypassing WASM", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		const tool = tools(f).add;
		const conflict = await tool.execute({ transitionType: "Burn" });
		expect(conflict).toMatchObject({ success: false });
		expect(conflict.message).toContain("already exists");
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.commands[0]).toMatchObject({
			payload: {
				action: "apply",
				existingPolicy: "reject-different",
				type: "transition-burn",
			},
		});
		expect(await tool.execute({ transitionType: "crossfade" })).toMatchObject({
			success: true,
			message: '"Fade" already applied at this cut point.',
		});
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.editor.command.historyLength).toBe(0);
	} finally {
		await f.dispose();
	}
});

test("actual AI explicit add appends duplicate endpoint pairs and fuzzy unknown type remains a host input failure", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		const tool = tools(f).add;
		const captured = await withHeadlessCommandCapture(f.session, (origin) =>
			withToolCommandOrigin(origin, f.session, () =>
				tool.execute({
					transitionType: "BuRn",
					duration: 0.5,
					elementAId: "a",
					elementBId: "b",
				}),
			),
		);
		expect(captured.value).toMatchObject({
			success: true,
			undoable: true,
			message: 'Added "Burn" transition (0.5s)',
		});
		expect(captured.ambiguous).toBe(false);
		expect(captured.commits).toHaveLength(1);
		expect(captured.commits[0]).toMatchObject({ before: 0, after: 1 });
		const after = await f.session.snapshot();
		const added = scene(after).tracks.main.transitions!.at(-1)!;
		const expected = structuredClone(scene(before));
		expected.tracks.main.transitions!.push({
			id: added.id,
			type: "transition-burn",
			duration: 60000,
			params: burnDefaults,
			enabled: true,
			elementAId: "a",
			elementBId: "b",
		});
		expectRawScenes(before, after, expected);
		expect(
			await tool.execute({ transitionType: "does-not-exist" }),
		).toMatchObject({
			success: false,
			message:
				'Unknown transition "does-not-exist". Use list_transitions to see available types.',
		});
		expect(await f.session.snapshot()).toEqual(after);
		expect(f.commands).toHaveLength(1);
	} finally {
		await f.dispose();
	}
});

test("actual AI query routes honor FIRST stored prefix or case-insensitive type match before any later exact ID", async () => {
	for (const prefix of [true, false]) {
		const query = prefix ? "needle" : "BURN";
		const f = await openFixture(
			documentFixture((source) => {
				source.tracks.main.transitions = [
					transition(prefix ? "needle-prefix" : "first", {
						type: "transition-burn",
					}),
					transition(query),
				];
				source.tracks.overlay[1].transitions!.push(
					transition(query, { elementAId: "oa", elementBId: "ob" }),
				);
			}),
		);
		try {
			const before = await f.session.snapshot();
			expect(
				await tools(f).duration.execute({
					transitionId: query,
					duration: 0.75,
				}),
			).toMatchObject({ success: true, undoable: true });
			const expected = structuredClone(scene(before));
			expected.tracks.main.transitions![0].duration = 90000;
			expectRawScenes(before, await f.session.snapshot(), expected);
			expect(f.commands[0]).toMatchObject({
				payload: {
					action: "set-duration",
					target: { mode: "first-match", query },
					policy: "direct",
					duration: 90000,
				},
			});
			expect(
				await tools(f).remove.execute({ transitionId: query }),
			).toMatchObject({ success: true, undoable: true });
			expected.tracks.main.transitions!.shift();
			expectRawScenes(before, await f.session.snapshot(), expected);
			expect(f.commands[1]).toMatchObject({
				payload: { action: "remove", target: { mode: "first-match", query } },
			});
		} finally {
			await f.dispose();
		}
	}
});

test("exact change-type resets complete params for all same IDs on source track only and preserves omitted legacy enabled", async () => {
	const f = await openFixture(
		documentFixture((source) => {
			const legacy = transition("existing", {
				elementAId: "b",
				elementBId: "c",
				type: "transition-burn",
			});
			delete legacy.params;
			delete legacy.enabled;
			source.tracks.main.transitions!.push(legacy);
		}),
	);
	try {
		await expectManagerEdit(
			f,
			() =>
				f.editor.timeline.changeTransitionType({
					target,
					newType: "transition-burn",
				}),
			(expected) => {
				for (const entry of expected.tracks.main.transitions!) {
					entry.type = "transition-burn";
					entry.params = burnDefaults;
				}
			},
		);
	} finally {
		await f.dispose();
	}
});

test("set-params replaces only target params without animation cleanup or equality dedup", async () => {
	const f = await openFixture(
		documentFixture((source) => {
			source.tracks.main.transitions!.push(
				transition("existing", { elementAId: "b", elementBId: "c" }),
			);
		}),
	);
	try {
		const params: TransitionParams = {
			nested: {
				rows: [
					[1, 2],
					[3, null],
				],
				portable: true,
			},
			text: "unchanged channels",
		};
		await expectManagerEdit(
			f,
			() => f.editor.timeline.updateTransitionParams({ target, params }),
			(expected) => {
				for (const entry of expected.tracks.main.transitions!)
					entry.params = params;
			},
		);
		const once = await f.session.snapshot();
		expect(
			await f.editor.timeline.updateTransitionParams({ target, params }),
		).toMatchObject({ status: "applied" });
		expect((await f.session.snapshot()).scenes).toEqual(once.scenes);
		expect((await f.session.snapshot()).revision.counter).toBe(2);
		expect(f.editor.command.historyLength).toBe(2);
	} finally {
		await f.dispose();
	}
});

test("direct duration accepts positive integer ticks without clip minimum and rejects nonpositive or fractional proposals", async () => {
	const f = await openFixture();
	try {
		await expectManagerEdit(
			f,
			() =>
				f.editor.timeline.setTransitionDuration({
					target,
					duration: 1,
					policy: "direct",
				}),
			(expected) => {
				expected.tracks.main.transitions![0].duration = 1;
			},
		);
		const before = await f.session.snapshot();
		for (const duration of [0, -1, 1.5]) {
			expect(
				(
					await apply(
						f,
						edit(`direct-${duration}`, "set-duration", {
							target,
							duration,
							policy: "direct",
						}),
					)
				).status,
			).toBe("failed");
			expect(await f.session.snapshot()).toEqual(before);
		}
	} finally {
		await f.dispose();
	}
});

test("properties duration rounds and floors at 12000 but has neither clip-span nor ten-second maximum", async () => {
	const f = await openFixture();
	try {
		for (const [duration, expectedDuration] of [
			[1.4, 12000],
			[12000.6, 12001],
			[2400000.4, 2400000],
		]) {
			await expectManagerEdit(
				f,
				() =>
					f.editor.timeline.setTransitionDuration({
						target,
						duration,
						policy: "properties",
					}),
				(expected) => {
					expected.tracks.main.transitions![0].duration = expectedDuration;
				},
			);
		}
		const before = await f.session.snapshot();
		expect(
			(
				await apply(
					f,
					edit("negative-properties", "set-duration", {
						target,
						duration: -10,
						policy: "properties",
					}),
				)
			).status,
		).toBe("failed");
		expect(await f.session.snapshot()).toEqual(before);
	} finally {
		await f.dispose();
	}
});

test("drag duration uses current FIRST endpoints once for duplicate IDs with rounding caps and minimum winning over short clips", async () => {
	for (const short of [false, true]) {
		const f = await openFixture(
			documentFixture((source) => {
				source.tracks.main.elements.find(
					(entry) => entry.id === "a",
				)!.duration = short ? 5000 : 30000;
				source.tracks.main.elements.find(
					(entry) => entry.id === "b",
				)!.duration = 100000;
				source.tracks.main.transitions!.push(
					transition("existing", {
						elementAId: "b",
						elementBId: "c",
						duration: 60000,
					}),
				);
			}),
		);
		try {
			for (const [duration, expectedDuration] of [
				[900000, short ? 12000 : 30000],
				[-1.5, 12000],
				[16000.6, short ? 12000 : 16001],
			]) {
				await expectManagerEdit(
					f,
					() =>
						f.editor.timeline.setTransitionDuration({
							target,
							duration,
							policy: "drag",
						}),
					(expected) => {
						for (const entry of expected.tracks.main.transitions!)
							entry.duration = expectedDuration;
					},
				);
			}
		} finally {
			await f.dispose();
		}
	}
});

test("unsafe proposals strict payload keys and recursive runtime params reject without revision selection history or redo loss", async () => {
	const f = await openFixture();
	try {
		await f.editor.timeline.setTransitionDuration({
			target,
			duration: 24000,
			policy: "direct",
		});
		await f.editor.command.undo();
		f.editor.selection.setSelectedElements({
			elements: [{ trackId: "graphics", elementId: "gauge" }],
		});
		const before = await f.session.snapshot();
		const selected = f.editor.selection.getSnapshot();
		const invalid = [
			edit("unsafe", "set-duration", {
				target,
				duration: Number.MAX_SAFE_INTEGER + 1,
				policy: "drag",
			}),
			edit("unsafe-negative", "set-duration", {
				target,
				duration: -Number.MAX_SAFE_INTEGER - 1,
				policy: "drag",
			}),
			edit("unknown-target-key", "remove", {
				target: { ...target, extra: true },
			}),
			edit("extra-action-field", "remove", { target, params: {} }),
			edit("empty-query", "remove", {
				target: { mode: "first-match", query: "" },
			}),
			edit("pixels", "set-params", {
				target,
				params: { nested: { pixels: [1, 2] } },
			}),
			edit("runtime", "set-params", {
				target,
				params: { nested: { buffer: [1, 2] } },
			}),
			edit("data-video", "set-params", {
				target,
				params: { nested: "data:video/mp4;base64,AAAA" },
			}),
		];
		for (const command of invalid) {
			expect((await apply(f, command)).status).toBe("failed");
			expect(await f.session.snapshot()).toEqual(before);
			expect(f.editor.selection.getSnapshot()).toEqual(selected);
			expect(f.editor.command.historyLength).toBe(0);
			expect(f.editor.command.canRedo()).toBe(true);
		}
	} finally {
		await f.dispose();
	}
});

test("same-type canonical exact detail alone maps to unchanged with no document revision history or redo change", async () => {
	const f = await openFixture();
	try {
		await f.editor.timeline.setTransitionDuration({
			target,
			duration: 24000,
			policy: "direct",
		});
		await f.editor.command.undo();
		const before = await f.session.snapshot();
		const selected = f.editor.selection.getSnapshot();
		expect(
			await apply(
				f,
				edit("same-type-raw", "change-type", {
					target,
					type: "transition-fade",
					params: {},
				}),
			),
		).toMatchObject({
			status: "failed",
			error: {
				code: "project-command-rejected",
				message: "transition type unchanged",
				detail: { reason: "payload-invalid" },
			},
		});
		expect(
			await f.editor.timeline.changeTransitionType({
				target,
				newType: "transition-fade",
			}),
		).toEqual({ status: "unchanged" });
		expect(await automatic(f, { transitionType: "transition-fade" })).toEqual({
			status: "unchanged",
		});
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.editor.selection.getSnapshot()).toEqual(selected);
		expect(f.editor.command.historyLength).toBe(0);
		expect(f.editor.command.canRedo()).toBe(true);
		await f.editor.command.redo();
		expect(
			scene(await f.session.snapshot()).tracks.main.transitions![0].duration,
		).toBe(24000);
	} finally {
		await f.dispose();
	}
});

test("missing UI exact target is unrecorded while actual AI query tools return their existing user-facing failure", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		expect(
			await f.editor.timeline.removeTransition({ target: exact("missing") }),
		).toMatchObject({
			status: "failed",
			error: {
				message: "transition not found",
				detail: { reason: "element-not-found" },
			},
		});
		const ai = tools(f);
		for (const tool of [ai.remove, ai.duration]) {
			expect(
				await tool.execute({ transitionId: "missing", duration: 1 }),
			).toMatchObject({
				success: false,
				message:
					'Transition "missing" not found. Use get_timeline to see current transitions.',
			});
		}
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.editor.command.historyLength).toBe(0);
		expect(f.commands).toHaveLength(3);
	} finally {
		await f.dispose();
	}
});

test("late invalid and unchanged inner operations abort an entire otherwise-valid batch atomically", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		for (const last of [
			edit("missing", "remove", { target: exact("missing") }),
			edit("same", "change-type", {
				target,
				type: "transition-fade",
				params: {},
			}),
		]) {
			const command = {
				kind: "timeline.batch",
				commandId: `batch-${last.commandId}`,
				expectedRevision: 0,
				sceneId: "linked",
				payload: {
					payloadVersion: 1,
					operations: [
						{
							kind: "timeline.edit-transition",
							payload: edit("first", "set-params", {
								target,
								params: { changed: true },
							}).payload,
						},
						{ kind: "timeline.edit-transition", payload: last.payload },
					],
				},
			} as unknown as TimelineEditCommand;
			expect((await apply(f, command)).status).toBe("failed");
			expect(await f.session.snapshot()).toEqual(before);
			expect(f.editor.command.historyLength).toBe(0);
			expect((await f.session.undoEdit()).status).not.toBe("applied");
		}
	} finally {
		await f.dispose();
	}
	for (const malformed of [{ enabled: "invalid" }, { params: [] }]) {
		const duplicate = await openFixture(
			documentFixture((source) => {
				source.tracks.main.transitions!.push({
					...transition("existing", { elementAId: "b", elementBId: "c" }),
					...malformed,
				} as unknown as Transition);
			}),
		);
		try {
			const before = await duplicate.session.snapshot();
			for (const action of ["set-params", "set-duration"] as const) {
				expect(
					await apply(
						duplicate,
						edit(`late-duplicate-${action}`, action, {
							target,
							...(action === "set-params"
								? { params: { replaced: true } }
								: { duration: 24000, policy: "direct" }),
						}),
					),
				).toMatchObject({
					status: "failed",
					error: {
						code: "project-command-rejected",
						message:
							"enabled" in malformed
								? "existing transition enabled must be boolean"
								: "existing transition params must be an object",
						detail: { reason: "payload-invalid" },
					},
				});
				expect(await duplicate.session.snapshot()).toEqual(before);
				expect(duplicate.editor.command.historyLength).toBe(0);
			}
		} finally {
			await duplicate.dispose();
		}
	}
});

test("remove cleans up every malformed or orphan source ID and history restores complete raw records", async () => {
	const f = await openFixture(
		documentFixture((source) => {
			source.tracks.main.transitions!.push(
				{
					...transition("existing"),
					enabled: "invalid",
					params: [1, { retained: true }],
				} as unknown as Transition,
				transition("existing", {
					elementAId: "missing-a",
					elementBId: "missing-b",
				}),
				transition("keep"),
			);
		}),
	);
	try {
		const { before, after } = await expectManagerEdit(
			f,
			() => f.editor.timeline.removeTransition({ target }),
			(expected) => {
				expected.tracks.main.transitions =
					expected.tracks.main.transitions!.filter(
						(entry) => entry.id !== "existing",
					);
			},
		);
		expect(f.editor.command.historyLength).toBe(1);
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		await f.editor.command.redo();
		expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
	} finally {
		await f.dispose();
	}
});

test("remove filters all same IDs only on source track and restores normal selected-transition history", async () => {
	const f = await openFixture(
		documentFixture((source) => {
			source.tracks.main.transitions!.push(
				transition("existing", { elementAId: "b", elementBId: "c" }),
				transition("keep"),
			);
		}),
	);
	try {
		f.editor.selection.setSelectedTransition({
			transition: { trackId: "source-main", transitionId: "existing" },
		});
		const selected = f.editor.selection.getSnapshot();
		const { before, after } = await expectManagerEdit(
			f,
			() => f.editor.timeline.removeTransition({ target }),
			(expected) => {
				expected.tracks.main.transitions =
					expected.tracks.main.transitions!.filter(
						(entry) => entry.id !== "existing",
					);
			},
		);
		expect(f.editor.selection.getSelectedTransition()).toBeNull();
		expect(f.editor.command.historyLength).toBe(1);
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		expect(f.editor.selection.getSnapshot()).toEqual(selected);
		await f.editor.command.redo();
		expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
		expect(f.editor.selection.getSelectedTransition()).toBeNull();
	} finally {
		await f.dispose();
	}
});

test("explicit add rejects source ID collision and invalid endpoints but accepts gaps overlaps and non-neighbors unchanged", async () => {
	const f = await openFixture(
		documentFixture((source) => {
			source.tracks.main.elements.find((entry) => entry.id === "b")!.startTime =
				60000;
		}),
	);
	try {
		const before = await f.session.snapshot();
		const fields = {
			sourceTrackId: "source-main",
			elementAId: "a",
			elementBId: "b",
			transitionId: "new",
			type: "plugin:transition",
			params: {},
			duration: 100,
		};
		for (const override of [
			{ transitionId: "existing" },
			{ elementBId: "a" },
			{ elementBId: "oa" },
			{ elementAId: "missing" },
			{ sourceTrackId: "graphics", elementAId: "gauge", elementBId: "gauge" },
			{
				sourceTrackId: "audio-track",
				elementAId: "audio",
				elementBId: "audio",
			},
			{ duration: 0 },
			{ duration: Number.MAX_SAFE_INTEGER + 1 },
		]) {
			expect(
				(await apply(f, edit("invalid-add", "add", { ...fields, ...override })))
					.status,
			).toBe("failed");
			expect(await f.session.snapshot()).toEqual(before);
		}
		for (const [index, [elementAId, elementBId]] of [
			["a", "c"],
			["a", "b"],
		].entries()) {
			expect(
				(
					await apply(
						f,
						edit(`explicit-${index}`, "add", {
							...fields,
							transitionId: `new-${index}`,
							elementAId,
							elementBId,
						}),
					)
				).status,
			).toBe("applied");
		}
		const after = await f.session.snapshot();
		const expected = structuredClone(scene(before));
		expected.tracks.main.transitions!.push(
			{
				id: "new-0",
				type: "plugin:transition",
				params: {},
				duration: 100,
				enabled: true,
				elementAId: "a",
				elementBId: "c",
			},
			{
				id: "new-1",
				type: "plugin:transition",
				params: {},
				duration: 100,
				enabled: true,
				elementAId: "a",
				elementBId: "b",
			},
		);
		expectRawScenes(before, after, expected);
	} finally {
		await f.dispose();
	}
});

test("a newer user selection during pending remove survives completion undo and redo without a stale override", async () => {
	const f = await openFixture();
	const gate = deferAdapter(f);
	let pending: Promise<TransitionEditResult> | undefined;
	try {
		f.editor.selection.setSelectedTransition({
			transition: { trackId: "source-main", transitionId: "existing" },
		});
		const before = await f.session.snapshot();
		pending = f.editor.timeline.removeTransition({ target });
		await gate.started;
		f.editor.selection.setSelectedTransition({
			transition: { trackId: "overlay-one", transitionId: "existing" },
		});
		const newer = f.editor.selection.getSnapshot();
		gate.release();
		expect(await pending).toMatchObject({ status: "applied" });
		const after = await f.session.snapshot();
		expect(f.editor.selection.getSnapshot()).toEqual(newer);
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		expect(f.editor.selection.getSnapshot()).toEqual(newer);
		await f.editor.command.redo();
		expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
		expect(f.editor.selection.getSnapshot()).toEqual(newer);
	} finally {
		gate.release();
		if (pending) await pending.catch(() => undefined);
		await f.dispose();
	}
});

test("pending transition edits cannot cross scene or project-adapter call bindings", async () => {
	for (const scope of ["scene", "project"] as const) {
		const f = await openFixture();
		const gate = deferAdapter(f);
		const get = f.editor.scenes.getActiveScene;
		const getOrNull = f.editor.scenes.getActiveSceneOrNull;
		let pending: Promise<TransitionEditResult> | undefined;
		try {
			const before = await f.session.snapshot();
			pending = f.editor.timeline.setTransitionDuration({
				target,
				duration: 24000,
				policy: "direct",
			});
			await gate.started;
			if (scope === "scene") {
				const other = f.active();
				other.id = "different-scene";
				f.editor.scenes.getActiveScene = () => other as unknown as TScene;
				f.editor.scenes.getActiveSceneOrNull = () => other as unknown as TScene;
			} else {
				f.editor.scenes.attachHeadlessSession(null);
				f.editor.scenes.attachHeadlessSession(
					createHeadlessProjectAdapter(f.session),
				);
			}
			gate.release();
			await pending.catch(() => undefined);
			expect(await f.session.snapshot()).toEqual(before);
			expect(f.commands).toHaveLength(0);
			expect(f.editor.command.historyLength).toBe(0);
		} finally {
			gate.release();
			if (pending) await pending.catch(() => undefined);
			f.editor.scenes.getActiveScene = get;
			f.editor.scenes.getActiveSceneOrNull = getOrNull;
			await f.dispose();
		}
	}
});

test("local endpoint preview is not Session work and settled drag uses authoritative spans while equal durations still record", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		f.editor.timeline.previewElements({
			updates: [
				{
					trackId: "source-main",
					elementId: "a",
					updates: { duration: mediaTime({ ticks: 20000 }) },
				},
			],
		});
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.commands).toHaveLength(0);
		expect(f.editor.command.historyLength).toBe(0);
		await expectManagerEdit(
			f,
			() =>
				f.editor.timeline.setTransitionDuration({
					target,
					duration: 900000,
					policy: "drag",
				}),
			(expected) => {
				expected.tracks.main.transitions![0].duration = 120000;
			},
		);
		const once = await f.session.snapshot();
		expect(
			await f.editor.timeline.setTransitionDuration({
				target,
				duration: 120000,
				policy: "direct",
			}),
		).toMatchObject({ status: "applied" });
		const twice = await f.session.snapshot();
		expect(twice.scenes).toEqual(once.scenes);
		expect(twice.revision.counter).toBe(2);
		expect(f.editor.command.historyLength).toBe(2);
		expect(f.commands).toHaveLength(2);
	} finally {
		await f.dispose();
	}
});
