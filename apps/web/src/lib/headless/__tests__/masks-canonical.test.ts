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
	type HeadlessProjectAdapter,
} from "@/core/managers/headless-project-adapter";
import { ScenesManager } from "@/core/managers/scenes-manager";
import { SelectionManager } from "@/core/managers/selection-manager";
import { TimelineManager } from "@/core/managers/timeline-manager";
import { registerDefaultMasks } from "@/lib/masks";
import type { TScene } from "@/lib/timeline";
import { mediaTime } from "@/lib/wasm";
import seed from "../../../../../../packages/api/__tests__/fixtures/timeline-edit-conformance.golden.json";
import golden from "../../../../../../packages/api/__tests__/fixtures/timeline-scene.golden.json";

type Json = Record<string, unknown>;
type Point = Json & {
	id: string;
	x: number;
	y: number;
	inX: number;
	inY: number;
	outX: number;
	outY: number;
};
type Mask = Json & {
	id: string;
	type: string;
	params: Json & { path?: Point[] };
};
type Element = Json & {
	id: string;
	masks?: Mask[];
	animations?: Record<string, Json>;
};
type Track = Json & { id: string; elements: Element[] };
type Scene = Json & {
	id: string;
	tracks: { main: Track; overlay: Track[]; audio: Track[] };
};

interface MaskFixture {
	editor: EditorCore;
	session: HeadlessSession;
	adapter: HeadlessProjectAdapter;
	commands: TimelineEditCommand[];
	outcomes: EditOutcome[];
	active: () => Scene;
	seek: (ticks: number) => void;
	dispose: () => Promise<void>;
}

const target = {
	trackId: "source-main",
	elementId: "source-video",
	maskId: "mask",
};
const bounds = { cx: 100, cy: 100, width: 200, height: 100, rotation: 37 };
const time = (ticks: number) => mediaTime({ ticks });

function point(
	id: string,
	x: number,
	y: number,
	inX = 0,
	inY = 0,
	outX = 0,
	outY = 0,
): Point {
	return {
		id,
		x,
		y,
		inX,
		inY,
		outX,
		outY,
		pointOpaque: { identity: id, retained: [null, true] },
	};
}

function channel(left = 0, right = 0.2): Json {
	return {
		keys: [
			{
				id: "left",
				time: 0,
				value: left,
				segmentToNext: "linear",
				keyOpaque: { identity: "left" },
			},
			{
				id: "right",
				time: 100,
				value: right,
				keyOpaque: { identity: "right" },
			},
		],
		extrapolation: { before: "hold", after: "hold" },
		channelOpaque: { retained: [1, "two"] },
	};
}

function freeform(): Mask {
	return {
		id: "mask",
		type: "freeform",
		maskOpaque: { retained: [null, { value: true }] },
		params: {
			centerX: 0,
			centerY: 0,
			rotation: 0,
			scale: 1,
			feather: 10,
			inverted: false,
			strokeWidth: 2,
			strokeColor: "#ffffff",
			strokeAlign: "center",
			closed: true,
			path: [
				point("a", -0.4, 0, 0, 0, 0.2, 0.4),
				point("b", 0.4, 0, -0.2, 0.4),
				point("c", 0, -0.4),
			],
			paramOpaque: { retained: [1, true, null] },
		},
	};
}

function scene(document: ProjectDocument, id = "linked"): Scene {
	const ref = document.scenes.find((entry) => entry.sceneId === id);
	if (!ref) throw new Error(`missing scene ${id}`);
	const payload = ref.payload as Json;
	return (payload.scenePayload ?? payload) as Scene;
}

function element(
	value: Scene,
	trackId = "source-main",
	elementId = "source-video",
): Element {
	const track = [
		value.tracks.main,
		...value.tracks.overlay,
		...value.tracks.audio,
	].find((candidate) => candidate.id === trackId);
	const found = track?.elements.find((candidate) => candidate.id === elementId);
	if (!found) throw new Error(`missing ${trackId}/${elementId}`);
	return found;
}

function mask(value: Scene): Mask {
	const found = element(value).masks?.find(
		(candidate) => candidate.id === "mask",
	);
	if (!found) throw new Error("missing freeform mask");
	return found;
}

function documentFixture(change?: (source: Scene) => void): ProjectDocument {
	const base = structuredClone(seed.seed) as unknown as ProjectDocument;
	const linked = structuredClone(golden.scene) as unknown as Scene;
	Object.assign(linked, {
		id: "linked",
		name: "Mask source",
		isMain: false,
		order: 1,
		sceneOpaque: { retained: [1, { name: "source" }] },
	});
	const source: Element = {
		id: "source-video",
		type: "video",
		name: "Rich source",
		mediaId: "source-media",
		startTime: 1000,
		duration: 240000,
		trimStart: 25,
		trimEnd: 75,
		sourceDuration: 250000,
		params: { opacity: 0.6, volume: -3, custom: { retained: true } },
		hidden: false,
		retime: { speed: 1.25, preservePitch: true, retimeOpaque: [1, 2] },
		effects: [
			{
				id: "effect",
				type: "effect-brightness",
				enabled: true,
				params: { bright: 0.2 },
				effectOpaque: true,
			},
		],
		masks: [
			freeform(),
			{
				id: "other",
				type: "rectangle",
				params: {
					centerX: 0.3,
					centerY: -0.2,
					width: 0.4,
					height: 0.5,
					rotation: 15,
					feather: 4,
					inverted: true,
				},
				maskOpaque: { other: true },
			},
		],
		animations: {
			"masks.mask.params.centerX": channel(),
			"masks.mask.params.centerY": channel(0, 0),
			"masks.mask.params.rotation": channel(0, 0),
			"masks.mask.params.scale": channel(1, 1),
			"masks.mask.params.feather": channel(20, 30),
			"masks.mask.params.strokeWidth": channel(2, 3),
			"masks.other.params.centerX": channel(0.3, 0.5),
			"masks.mask.params.centerX.extra": channel(4, 5),
			"masks.mask.params.vendor": channel(6, 7),
			"masks.mask.params.": channel(8, 9),
			"masks.mask.centerX": channel(10, 11),
			"masks..params.centerX": channel(12, 13),
			opacity: channel(0.6, 0.8),
			"effects.effect.bright": channel(0.2, 0.4),
		},
		elementOpaque: { retained: ["source", { nested: null }] },
	};
	const gauge: Element = {
		id: "gauge",
		type: "gauge",
		name: "Adjacent gauge",
		gaugeId: "speed",
		bindings: { value: "speed", unit: "km/h" },
		startTime: 0,
		duration: 240000,
		trimStart: 0,
		trimEnd: 0,
		params: { min: 0, max: 200, label: "Speed" },
		effects: [],
		masks: [],
		gaugeOpaque: { retained: [true, { nested: [1, 2] }] },
	};
	linked.tracks = {
		main: {
			id: "source-main",
			type: "video",
			name: "Main",
			hidden: false,
			muted: false,
			trackOpaque: { retained: true },
			elements: [source, gauge],
		},
		overlay: ["duplicate-one", "duplicate-two"].map((id, index) => ({
			id,
			type: "video",
			name: id,
			hidden: false,
			muted: false,
			trackOpaque: { duplicate: index },
			elements: [
				{
					...structuredClone(source),
					name: id,
					masks: [
						{
							id: "independent",
							type: "plugin:mask",
							params: { text: id, nested: [index, null] },
						},
					],
					duplicateOpaque: { retained: id },
				},
			],
		})),
		audio: [
			{
				id: "audio-track",
				type: "audio",
				name: "Audio",
				hidden: false,
				muted: false,
				elements: [
					{
						id: "audio",
						type: "audio",
						name: "Audio",
						mediaId: "audio-media",
						startTime: 0,
						duration: 240000,
						trimStart: 0,
						trimEnd: 0,
						params: { volume: -4 },
						audioOpaque: true,
					},
				],
			},
		],
	};
	change?.(linked);
	const main = structuredClone(linked);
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
					duration: 240000,
					trimStart: 0,
					trimEnd: 0,
					params: { opacity: 0.9 },
					templateId: "linked",
					templateScene: structuredClone(linked),
					templateOpaque: { retained: [1, 2] },
				},
				{ ...structuredClone(gauge), id: "main-gauge" },
			],
		},
		overlay: [],
		audio: [],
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

async function openFixture(document = documentFixture()): Promise<MaskFixture> {
	registerDefaultMasks();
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
	let playhead = time(1050);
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
			playhead = time(ticks);
		},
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
	overrides: Json = {},
): TimelineEditCommand {
	return {
		kind: "timeline.edit-mask",
		commandId,
		expectedRevision: 0,
		sceneId: "linked",
		payload: {
			payloadVersion: 1,
			elementId: "source-video",
			sourceTrackId: "source-main",
			action,
			...fields,
			...overrides,
		},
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

function expectRawScenes(
	before: ProjectDocument,
	after: ProjectDocument,
	expectedSource: Scene,
) {
	const expectedMain = structuredClone(scene(before, "main"));
	expectedMain.tracks.main.elements[0].templateScene =
		structuredClone(expectedSource);
	expect(scene(after)).toEqual(expectedSource);
	expect(scene(after, "main")).toEqual(expectedMain);
	for (const ref of after.scenes) {
		expect((ref.payload as Json).wrapperOpaque).toEqual(
			(
				before.scenes.find((entry) => entry.sceneId === ref.sceneId)
					?.payload as Json
			).wrapperOpaque,
		);
	}
}

function expectGeometry(actual: Scene, expected: Scene) {
	const actualPath = mask(actual).params.path;
	const expectedPath = mask(expected).params.path;
	if (!actualPath || !expectedPath)
		throw new Error("expected actual array paths");
	expect(actualPath).toHaveLength(expectedPath.length);
	for (let index = 0; index < expectedPath.length; index += 1) {
		const received = actualPath[index];
		const wanted = expectedPath[index];
		expect(Object.keys(received).sort()).toEqual(Object.keys(wanted).sort());
		for (const [key, value] of Object.entries(wanted)) {
			if (typeof value === "number")
				expect(received[key] as number).toBeCloseTo(value, 5);
			else expect(received[key]).toEqual(value);
		}
	}
	const exact = structuredClone(actual);
	mask(exact).params.path = structuredClone(expectedPath);
	expect(exact).toEqual(expected);
}

function previewMasks(f: MaskFixture, masks: Mask[], trackId = "source-main") {
	f.editor.timeline.previewElements({
		updates: [
			{ trackId, elementId: "source-video", updates: { masks } as never },
		],
	});
}

function deferAdapter(f: MaskFixture) {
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

test("one mask list revision publishes complete source and linked scenes and round-trips full history", async () => {
	const f = await openFixture();
	const patches: unknown[] = [];
	const unsubscribe = f.adapter.subscribeScenePatches((patch) => {
		patches.push(patch);
	});
	try {
		const before = await f.session.snapshot();
		const expected = structuredClone(scene(before));
		const replacement: Mask[] = [
			{
				id: "portable",
				type: "plugin:mask",
				params: {
					nested: {
						points: [
							[1, 2],
							[3, 4],
						],
					},
					nullable: null,
				},
				contributionOpaque: [null, true, { retained: "yes" }],
			},
		];
		element(expected).masks = replacement;
		await f.editor.timeline.updateElements({
			updates: [
				{
					trackId: target.trackId,
					elementId: target.elementId,
					patch: { masks: replacement } as never,
				},
			],
		});
		const after = await f.session.snapshot();
		expect(after.revision.counter).toBe(before.revision.counter + 1);
		expect(f.editor.command.historyLength).toBe(1);
		expect(f.commands).toHaveLength(1);
		expect(f.commands[0]).toMatchObject({
			kind: "timeline.batch",
			payload: {
				operations: [
					{
						kind: "timeline.edit-mask",
						payload: {
							action: "replace-list",
							sourceTrackId: "source-main",
							masks: replacement,
						},
					},
				],
			},
		});
		expectRawScenes(before, after, expected);
		expect(patches).toHaveLength(1);
		const expectedMain = structuredClone(scene(before, "main"));
		expectedMain.tracks.main.elements[0].templateScene =
			structuredClone(expected);
		expect(JSON.parse(JSON.stringify(patches[0]))).toEqual({
			kind: "document",
			scenes: [expectedMain, expected],
		});
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		await f.editor.command.redo();
		expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
	} finally {
		unsubscribe();
		await f.dispose();
	}
});

test("mask removal deletes exactly recognized numeric channels and preserves deeper unknown and other-mask paths", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		const expected = structuredClone(scene(before));
		element(expected).masks = [structuredClone(element(expected).masks![1])];
		for (const key of [
			"centerX",
			"centerY",
			"rotation",
			"scale",
			"feather",
			"strokeWidth",
		])
			delete element(expected).animations![`masks.mask.params.${key}`];
		await f.editor.timeline.removeMask(target);
		const after = await f.session.snapshot();
		expectRawScenes(before, after, expected);
		expect(f.commands.at(-1)).toMatchObject({
			kind: "timeline.edit-mask",
			payload: {
				action: "remove",
				maskId: "mask",
				sourceTrackId: "source-main",
			},
		});
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		await f.editor.command.redo();
		expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
	} finally {
		await f.dispose();
	}
});

test("removing the last recognized channel omits animations instead of keeping an empty object", async () => {
	const f = await openFixture(
		documentFixture((source) => {
			element(source).animations = { "masks.mask.params.centerX": channel() };
		}),
	);
	try {
		const before = await f.session.snapshot();
		const expected = structuredClone(scene(before));
		element(expected).masks = [structuredClone(element(expected).masks![1])];
		delete element(expected).animations;
		expect(
			(await apply(f, edit("last-channel", "remove", { maskId: "mask" })))
				.status,
		).toBe("applied");
		expectRawScenes(before, await f.session.snapshot(), expected);
	} finally {
		await f.dispose();
	}
});

test("set-inverted is an explicit boolean intent and manager toggles retain every other raw field", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		const expected = structuredClone(scene(before));
		mask(expected).params.inverted = true;
		await f.editor.timeline.toggleMaskInverted(target);
		expect(f.commands.at(-1)).toMatchObject({
			kind: "timeline.edit-mask",
			payload: { action: "set-inverted", inverted: true },
		});
		expectRawScenes(before, await f.session.snapshot(), expected);
		await f.editor.timeline.toggleMaskInverted(target);
		expect(f.commands.at(-1)).toMatchObject({
			payload: { action: "set-inverted", inverted: false },
		});
		expectRawScenes(before, await f.session.snapshot(), scene(before));
	} finally {
		await f.dispose();
	}
});

test("captured animated params preserve static baselines plus channel and key metadata with a new host identity", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		const portablePath = [point("replacement", 0.1, -0.2)];
		await f.editor.timeline.updateMaskParams({
			...target,
			params: {
				centerX: 0.4,
				path: portablePath,
				closed: false,
				strokeColor: "#123456",
				label: "changed",
				future: { values: [1, null, true] },
			} as never,
			localTime: time(50),
		});
		const command = f.commands.at(-1) as unknown as {
			kind: string;
			payload: Json & { keyframeIds: Record<string, string> };
		};
		expect(command.kind).toBe("timeline.edit-mask");
		expect(command.payload).toMatchObject({
			action: "params",
			localTime: 50,
			params: { centerX: 0.4, path: portablePath },
		});
		const keyId = command.payload.keyframeIds.centerX;
		expect(typeof keyId).toBe("string");
		expect(keyId.length).toBeGreaterThan(0);
		expect(["left", "right"]).not.toContain(keyId);
		const expected = structuredClone(scene(before));
		Object.assign(mask(expected).params, {
			path: portablePath,
			closed: false,
			strokeColor: "#123456",
			label: "changed",
			future: { values: [1, null, true] },
		});
		element(expected).animations!["masks.mask.params.centerX"].keys = [
			{
				id: "left",
				time: 0,
				value: 0,
				segmentToNext: "linear",
				tangentMode: "flat",
				keyOpaque: { identity: "left" },
			},
			{
				id: keyId,
				time: 50,
				value: 0.4,
				segmentToNext: "linear",
				tangentMode: "flat",
			},
			{
				id: "right",
				time: 100,
				value: 0.2,
				segmentToNext: "linear",
				tangentMode: "flat",
				keyOpaque: { identity: "right" },
			},
		];
		const after = await f.session.snapshot();
		expectRawScenes(before, after, expected);
		expect(mask(scene(after)).params.centerX).toBe(0);
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		f.seek(9000);
		await f.editor.command.redo();
		expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
	} finally {
		await f.dispose();
	}
});

test("deleting animated freeform points opens a short path and preserves numeric baselines channels and undo", async () => {
	const f = await openFixture(
		documentFixture((source) => {
			const targetElement = element(source);
			if (!targetElement.animations) targetElement.animations = {};
			targetElement.animations["masks.mask.params.path.b.x"] = channel(
				0.4,
				0.5,
			);
		}),
	);
	try {
		f.editor.selection.setSelectedMaskPoints({
			selection: { ...target, pointIds: ["b"] },
		});
		const selected = f.editor.selection.getSnapshot();
		const before = await f.session.snapshot();
		const expected = structuredClone(scene(before));
		mask(expected).params.path = [
			point("a", -0.4, 0, 0, 0, 0.2, 0.4),
			point("c", 0, -0.4),
		];
		mask(expected).params.closed = false;
		const expectedElement = element(expected);
		if (expectedElement.animations)
			delete expectedElement.animations["masks.mask.params.path.b.x"];
		await f.editor.timeline.deleteFreeformMaskPoints({
			...target,
			pointIds: ["b"],
		});
		expectRawScenes(before, await f.session.snapshot(), expected);
		expect(
			element(scene(await f.session.snapshot())).animations?.[
				"masks.mask.params.path.b.x"
			],
		).toBeUndefined();
		expect(f.editor.selection.getSelectedMaskPointSelection()).toBeNull();
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		expect(f.editor.selection.getSnapshot()).toEqual(selected);
	} finally {
		await f.dispose();
	}
});

test("freeform handle preview commits only its stable point channel without baking the sampled base", async () => {
	const f = await openFixture(
		documentFixture((source) => {
			const targetElement = element(source);
			if (!targetElement.animations) targetElement.animations = {};
			targetElement.animations["masks.mask.params.path.a.x"] = channel(
				-0.4,
				0.4,
			);
		}),
	);
	try {
		const before = await f.session.snapshot();
		const authoredPath = mask(scene(before)).params.path;
		if (!authoredPath) throw new Error("fixture path missing");
		const proposed = structuredClone(authoredPath);
		const firstPoint = proposed[0];
		if (!firstPoint) throw new Error("fixture point missing");
		firstPoint.x = 0.2;
		f.editor.timeline.previewMaskParams({
			...target,
			params: { path: proposed },
			localTime: time(50),
		});
		await f.editor.timeline.commitPreview();
		const after = await f.session.snapshot();
		const stored = element(scene(after));
		expect(stored.masks?.[0].params.path?.[0].x).toBe(-0.4);
		expect(
			stored.animations?.["masks.mask.params.path.a.x"]?.keys,
		).toMatchObject([
			{ time: 0, value: -0.4 },
			{ time: 50, value: 0.2 },
			{ time: 100, value: 0.4 },
		]);
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		await f.editor.command.redo();
		expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
	} finally {
		await f.dispose();
	}
});

test("inserting on an animated cubic has a fixed De Casteljau oracle and changes only the static array path", async () => {
	const f = await openFixture(
		documentFixture((source) => {
			mask(source).params.closed = false;
			mask(source).params.path = [
				point("a", -0.4, 0, 0, 0, 0.2, 0.4),
				point("b", 0.4, 0, -0.2, 0.4),
			];
		}),
	);
	try {
		const before = await f.session.snapshot();
		expect(
			(
				await apply(
					f,
					edit("cubic", "insert-point", {
						maskId: "mask",
						pointId: "inserted",
						segmentIndex: 0,
						canvasPoint: { x: 120, y: 130 },
						bounds,
						localTime: 50,
					}),
				)
			).status,
		).toBe("applied");
		const expected = structuredClone(scene(before));
		mask(expected).params.path = [
			point("a", -0.4, 0, 0, 0, 0.1, 0.2),
			{ id: "inserted", x: 0, y: 0.3, inX: -0.15, inY: 0, outX: 0.15, outY: 0 },
			point("b", 0.4, 0, -0.1, 0.2),
		];
		const after = await f.session.snapshot();
		expectGeometry(scene(after), expected);
		const expectedMain = structuredClone(scene(before, "main"));
		expectedMain.tracks.main.elements[0].templateScene = scene(after);
		expect(scene(after, "main")).toEqual(expectedMain);
		await f.session.undoEdit();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		await f.session.redoEdit();
		expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
	} finally {
		await f.dispose();
	}
});

test("redoing manager insertion uses captured local time after seeking and restores generated ID selection", async () => {
	const f = await openFixture(
		documentFixture((source) => {
			mask(source).params.path = [
				point("a", -0.2, -0.1),
				point("b", 0.2, -0.1),
				point("c", 0, 0.2),
			];
			element(source).animations!["masks.mask.params.centerX"] = channel(
				0,
				0.4,
			);
			element(source).animations!["masks.mask.params.centerY"] = channel(
				-0.1,
				-0.1,
			);
			element(source).animations!["masks.mask.params.rotation"] = channel(
				45,
				45,
			);
			element(source).animations!["masks.mask.params.scale"] = channel(2, 2);
		}),
	);
	try {
		f.editor.selection.setSelectedElements({
			elements: [{ trackId: "source-main", elementId: "gauge" }],
		});
		const selected = f.editor.selection.getSnapshot();
		const before = await f.session.snapshot();
		f.seek(1000);
		// center=(700,200); rotating (0,-100) by 45 degrees gives this fixed canvas position.
		await f.editor.timeline.insertFreeformMaskPoint({
			...target,
			segmentIndex: 0,
			canvasPoint: { x: 770.7106781186548, y: 129.28932188134524 },
			bounds: { cx: 500, cy: 250, width: 1000, height: 500, rotation: 0 },
			localTime: time(50),
		});
		const wire = f.commands.at(-1) as unknown as {
			payload: { pointId: string; localTime: number };
		};
		expect(wire.payload.localTime).toBe(50);
		expect(wire.payload.pointId.length).toBeGreaterThan(0);
		const expected = structuredClone(scene(before));
		mask(expected).params.path = [
			point("a", -0.2, -0.1),
			{
				id: wire.payload.pointId,
				x: 0,
				y: -0.1,
				inX: -0.1,
				inY: 0,
				outX: 0.1,
				outY: 0,
			},
			point("b", 0.2, -0.1),
			point("c", 0, 0.2),
		];
		const after = await f.session.snapshot();
		expectGeometry(scene(after), expected);
		expect(f.editor.selection.getSelectedMaskPointSelection()).toEqual({
			...target,
			pointIds: [wire.payload.pointId],
		});
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		expect(f.editor.selection.getSnapshot()).toEqual(selected);
		f.seek(100000);
		await f.editor.command.redo();
		expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
		expect(
			f.editor.selection.getSelectedMaskPointSelection()?.pointIds,
		).toEqual([wire.payload.pointId]);
	} finally {
		await f.dispose();
	}
});

test("geometry samples cubic hold and linear extrapolation at captured local time without persisting sampled transforms", async () => {
	const f = await openFixture(
		documentFixture((source) => {
			mask(source).params.path = [
				point("a", -0.4, 0, 0, 0, 0.2, 0.4),
				point("b", 0.4, 0, -0.2, 0.4),
			];
			mask(source).params.closed = false;
			element(source).animations!["masks.mask.params.centerX"] = {
				keys: [
					{
						id: "curve-left",
						time: 0,
						value: 0,
						segmentToNext: "bezier",
						rightHandle: { dt: 100 / 3, dv: 0.2 },
						keyOpaque: true,
					},
					{
						id: "curve-right",
						time: 100,
						value: 0.2,
						leftHandle: { dt: -100 / 3, dv: -0.2 },
					},
				],
				extrapolation: { before: "hold", after: "hold" },
				curveOpaque: [1, 2],
			};
			element(source).animations!["masks.mask.params.centerY"] = {
				keys: [
					{ id: "hold-left", time: 0, value: 0, segmentToNext: "step" },
					{ id: "hold-right", time: 100, value: 0.3 },
				],
			};
			element(source).animations!["masks.mask.params.scale"] = {
				keys: [
					{ id: "scale-left", time: 0, value: 1, segmentToNext: "linear" },
					{ id: "scale-right", time: 10, value: 1.2 },
				],
				extrapolation: { before: "hold", after: "linear" },
				extrapolationOpaque: true,
			};
		}),
	);
	try {
		const before = await f.session.snapshot();
		// At t=.25 the scalar cubic is .0875; step centerY=0 and extrapolated scale=1.5.
		expect(
			(
				await apply(
					f,
					edit("sample-curves", "insert-point", {
						maskId: "mask",
						pointId: "curve-point",
						segmentIndex: 0,
						canvasPoint: { x: 117.5, y: 145 },
						bounds,
						localTime: 25,
					}),
				)
			).status,
		).toBe("applied");
		const expected = structuredClone(scene(before));
		mask(expected).params.path = [
			point("a", -0.4, 0, 0, 0, 0.1, 0.2),
			{
				id: "curve-point",
				x: 0,
				y: 0.3,
				inX: -0.15,
				inY: 0,
				outX: 0.15,
				outY: 0,
			},
			point("b", 0.4, 0, -0.1, 0.2),
		];
		expectGeometry(scene(await f.session.snapshot()), expected);
	} finally {
		await f.dispose();
	}
});

test("static and animated append have distinct fixed recentering and transform-persistence oracles", async () => {
	for (const animated of [false, true]) {
		const f = await openFixture(
			documentFixture((source) => {
				mask(source).params.path = [point("a", -0.25, 0), point("b", 0.25, 0)];
				if (!animated)
					for (const key of ["centerX", "centerY", "rotation", "scale"])
						delete element(source).animations![`masks.mask.params.${key}`];
			}),
		);
		try {
			const before = await f.session.snapshot();
			expect(
				(
					await apply(
						f,
						edit(`append-${animated}`, "append-point", {
							maskId: "mask",
							pointId: "appended",
							canvasPoint: { x: 250, y: 150 },
							bounds,
							localTime: 50,
						}),
					)
				).status,
			).toBe("applied");
			const expected = structuredClone(scene(before));
			mask(expected).params.path = animated
				? [
						point("a", -0.25, 0),
						point("b", 0.25, 0),
						{
							id: "appended",
							x: 0.65,
							y: 0.5,
							inX: 0,
							inY: 0,
							outX: 0,
							outY: 0,
						},
					]
				: [
						point("a", -0.5, -0.25),
						point("b", 0, -0.25),
						{
							id: "appended",
							x: 0.5,
							y: 0.25,
							inX: 0,
							inY: 0,
							outX: 0,
							outY: 0,
						},
					];
			if (!animated)
				Object.assign(mask(expected).params, { centerX: 0.25, centerY: 0.25 });
			expectGeometry(scene(await f.session.snapshot()), expected);
		} finally {
			await f.dispose();
		}
	}
});

test("first nonanimated manager append resets rotation and scale, preserves ID, and leaves selection unchanged", async () => {
	const f = await openFixture(
		documentFixture((source) => {
			for (const key of ["centerX", "centerY", "rotation", "scale"])
				delete element(source).animations![`masks.mask.params.${key}`];
			Object.assign(mask(source).params, { path: [], rotation: 90, scale: 2 });
		}),
	);
	try {
		f.editor.selection.setSelectedElements({
			elements: [{ trackId: "source-main", elementId: "gauge" }],
		});
		const before = await f.session.snapshot();
		const selected = f.editor.selection.getSnapshot();
		await f.editor.timeline.appendFreeformMaskPoint({
			...target,
			canvasPoint: { x: 140, y: 70 },
			bounds,
			localTime: time(50),
		});
		const wire = f.commands.at(-1) as unknown as {
			payload: { action: string; pointId: string };
		};
		expect(wire.payload.action).toBe("append-point");
		expect(wire.payload.pointId.length).toBeGreaterThan(0);
		const expected = structuredClone(scene(before));
		Object.assign(mask(expected).params, {
			path: [
				{
					id: wire.payload.pointId,
					x: 0,
					y: 0,
					inX: 0,
					inY: 0,
					outX: 0,
					outY: 0,
				},
			],
			centerX: 0.2,
			centerY: -0.3,
			rotation: 0,
			scale: 1,
		});
		const after = await f.session.snapshot();
		expectGeometry(scene(after), expected);
		expect(f.editor.selection.getSnapshot()).toEqual(selected);
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		expect(f.editor.selection.getSnapshot()).toEqual(selected);
		await f.editor.command.redo();
		expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
		expect(f.editor.selection.getSnapshot()).toEqual(selected);
	} finally {
		await f.dispose();
	}
});

test("mask capabilities allow exactly video image graphic and effect and reject unsupported targets atomically", async () => {
	for (const kind of [
		"video",
		"image",
		"graphic",
		"effect",
		"text",
		"gauge",
		"sticker",
		"audio",
		"template-clip",
	]) {
		const f = await openFixture(
			documentFixture((source) => {
				element(source).type = kind;
			}),
		);
		try {
			const before = await f.session.snapshot();
			const selected = f.editor.selection.getSnapshot();
			const result = await apply(
				f,
				edit(`capability-${kind}`, "replace-list", { masks: [] }),
			);
			if (["video", "image", "graphic", "effect"].includes(kind)) {
				expect(result.status).toBe("applied");
				const expected = structuredClone(scene(before));
				element(expected).masks = [];
				expectRawScenes(before, await f.session.snapshot(), expected);
			} else {
				expect(result.status).toBe("failed");
				expect(await f.session.snapshot()).toEqual(before);
				expect(f.editor.command.historyLength).toBe(0);
				expect(f.editor.selection.getSnapshot()).toEqual(selected);
				expect((await f.session.undoEdit()).status).not.toBe("applied");
			}
		} finally {
			await f.dispose();
		}
	}
});

test("all same-ID records on the source track update but neither other track is touched and invalid duplicates roll back", async () => {
	for (const invalidDuplicate of [false, true]) {
		const f = await openFixture(
			documentFixture((source) => {
				source.tracks.main.elements.push({
					...structuredClone(element(source)),
					type: invalidDuplicate ? "gauge" : "image",
					duplicateOpaque: { sameTrack: true },
				});
			}),
		);
		try {
			const before = await f.session.snapshot();
			const result = await apply(
				f,
				edit(`duplicate-${invalidDuplicate}`, "set-inverted", {
					maskId: "mask",
					inverted: true,
				}),
			);
			if (invalidDuplicate) {
				expect(result.status).toBe("failed");
				expect(await f.session.snapshot()).toEqual(before);
			} else {
				expect(result.status).toBe("applied");
				const expected = structuredClone(scene(before));
				for (const item of expected.tracks.main.elements.filter(
					(candidate) => candidate.id === "source-video",
				))
					item.masks![0].params.inverted = true;
				expectRawScenes(before, await f.session.snapshot(), expected);
			}
		} finally {
			await f.dispose();
		}
	}
});

test("malformed actions and late invalid batches leave document revision history and selection unchanged", async () => {
	const f = await openFixture();
	try {
		await f.editor.timeline.toggleMaskInverted(target);
		await f.editor.command.undo();
		f.editor.selection.setSelectedElements({
			elements: [{ trackId: "source-main", elementId: "gauge" }],
		});
		const selected = f.editor.selection.getSnapshot();
		const before = await f.session.snapshot();
		const invalid = [
			edit(
				"bad-source",
				"remove",
				{ maskId: "mask" },
				{ sourceTrackId: "missing" },
			),
			edit("bad-boolean", "set-inverted", { maskId: "mask", inverted: "true" }),
			edit("missing-host-key", "params", {
				maskId: "mask",
				params: { centerX: 0.4 },
				localTime: 50,
			}),
			edit("negative-segment", "insert-point", {
				maskId: "mask",
				pointId: "bad",
				segmentIndex: -1,
				canvasPoint: { x: 1, y: 2 },
				bounds,
				localTime: 50,
			}),
			edit("fractional-time", "append-point", {
				maskId: "mask",
				pointId: "bad",
				canvasPoint: { x: 1, y: 2 },
				bounds,
				localTime: 0.5,
			}),
			edit("unknown-bounds", "append-point", {
				maskId: "mask",
				pointId: "bad",
				canvasPoint: { x: 1, y: 2 },
				bounds: { ...bounds, extra: true },
				localTime: 50,
			}),
			edit("runtime-data", "replace-list", {
				masks: [
					{
						id: "bad",
						type: "plugin:mask",
						params: { nested: { image: "data:image/png;base64,AAAA" } },
					},
				],
			}),
			edit("recursive-pixels", "params", {
				maskId: "mask",
				params: { future: { pixels: [1, 2, 3] } },
				localTime: 50,
			}),
			edit("recursive-buffer", "params", {
				maskId: "mask",
				params: { future: { buffer: [1, 2, 3] } },
				localTime: 50,
			}),
			edit("extra-action-field", "remove", { maskId: "mask", masks: [] }),
			{
				kind: "timeline.batch",
				commandId: "late-invalid",
				expectedRevision: before.revision.counter,
				sceneId: "linked",
				payload: {
					payloadVersion: 1,
					operations: [
						{
							kind: "timeline.edit-mask",
							payload: edit("valid-first", "set-inverted", {
								maskId: "mask",
								inverted: true,
							}).payload,
						},
						{
							kind: "timeline.edit-mask",
							payload: edit("invalid-last", "remove", { maskId: "missing" })
								.payload,
						},
					],
				},
			} as unknown as TimelineEditCommand,
		];
		for (const command of invalid) {
			expect((await apply(f, command)).status).toBe("failed");
			expect(await f.session.snapshot()).toEqual(before);
			expect(f.editor.command.historyLength).toBe(0);
			expect(f.editor.command.canRedo()).toBe(true);
			expect(f.editor.selection.getSnapshot()).toEqual(selected);
		}
	} finally {
		await f.dispose();
	}
});

test("pure mask palette and portable parameter previews commit one qualified replace-list batch without whole tracks", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		const replacement: Mask[] = [
			freeform(),
			{
				id: "pixel",
				type: "pixelmask",
				params: {
					body: {
						strokes: [
							[1, 2],
							[3, 4],
						],
						portableOpaque: true,
					},
				},
			},
		];
		Object.assign(replacement[0].params, {
			strokeColor: "#ff00ff",
			feather: 7,
			label: "Preview text",
			closed: false,
		});
		previewMasks(f, replacement);
		expect<unknown>(f.editor.timeline.getPreviewElementPatches()).toEqual([
			{
				trackId: "source-main",
				elementId: "source-video",
				patch: { masks: replacement },
			},
		]);
		expect(f.editor.timeline.getPreviewTracks()).toBe(
			f.editor.timeline.getPreviewTracks(),
		);
		const preview =
			f.editor.timeline.getPreviewTracks() as unknown as Scene["tracks"];
		expect(preview.main.elements[0]).toEqual({
			...element(scene(before)),
			masks: replacement,
		});
		expect(preview.overlay).toEqual(scene(before).tracks.overlay);
		await f.editor.timeline.commitPreview();
		expect(f.commands).toHaveLength(1);
		expect(f.commands[0]).toMatchObject({
			kind: "timeline.batch",
			payload: {
				payloadVersion: 1,
				operations: [
					{
						kind: "timeline.edit-mask",
						payload: {
							payloadVersion: 1,
							action: "replace-list",
							elementId: "source-video",
							sourceTrackId: "source-main",
							masks: replacement,
						},
					},
				],
			},
		});
		const wire = f.commands[0] as unknown as {
			payload: { operations: Array<{ payload: Json }> };
		};
		expect(wire.payload.operations).toHaveLength(1);
		expect(Object.keys(wire.payload.operations[0].payload).sort()).toEqual([
			"action",
			"elementId",
			"masks",
			"payloadVersion",
			"sourceTrackId",
		]);
		const expected = structuredClone(scene(before));
		element(expected).masks = replacement;
		const after = await f.session.snapshot();
		expectRawScenes(before, after, expected);
		expect(f.editor.command.historyLength).toBe(1);
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		await f.editor.command.redo();
		expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
	} finally {
		await f.dispose();
	}
});

test("animated params preview settles explicit captured params intent rather than a UI whole-animation snapshot", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		f.editor.timeline.previewMaskParams({
			...target,
			params: {
				centerX: 0.4,
				strokeColor: "#123456",
				future: { values: [1, null] },
			} as never,
			localTime: time(50),
		});
		expect(f.editor.timeline.getPreviewElementPatches()).toHaveLength(1);
		expect(f.editor.timeline.getPreviewTracks()).toBe(
			f.editor.timeline.getPreviewTracks(),
		);
		f.seek(10000);
		await f.editor.timeline.commitPreview();
		expect(f.commands).toHaveLength(1);
		const command = f.commands[0] as unknown as {
			kind: string;
			payload: {
				operations: Array<{
					kind: string;
					payload: Json & { keyframeIds: Record<string, string> };
				}>;
			};
		};
		expect(command.kind).toBe("timeline.batch");
		expect(command.payload.operations).toHaveLength(1);
		const operation = command.payload.operations[0];
		expect(operation).toMatchObject({
			kind: "timeline.edit-mask",
			payload: {
				action: "params",
				maskId: "mask",
				sourceTrackId: "source-main",
				localTime: 50,
				params: {
					centerX: 0.4,
					strokeColor: "#123456",
					future: { values: [1, null] },
				},
			},
		});
		expect(operation.payload).not.toHaveProperty("animations");
		expect(operation.payload).not.toHaveProperty("tracks");
		const after = await f.session.snapshot();
		expect(mask(scene(after)).params.centerX).toBe(
			mask(scene(before)).params.centerX,
		);
		expect(mask(scene(after)).params).toMatchObject({
			strokeColor: "#123456",
			future: { values: [1, null] },
		});
		expect(
			element(scene(after)).animations!["masks.mask.params.centerX"].keys,
		).toContainEqual({
			id: operation.payload.keyframeIds.centerX,
			time: 50,
			value: 0.4,
			segmentToNext: "linear",
			tangentMode: "flat",
		});
		expect(f.editor.command.historyLength).toBe(1);
	} finally {
		await f.dispose();
	}
});

test("cancelled and rejected mask previews clear overlays notify and preserve document history and selection", async () => {
	const f = await openFixture();
	let notifications = 0;
	const unsubscribe = f.editor.timeline.subscribe(() => {
		notifications += 1;
	});
	try {
		const before = await f.session.snapshot();
		const selected = f.editor.selection.getSnapshot();
		previewMasks(f, []);
		const cancelNotifications = notifications;
		f.editor.timeline.discardPreview();
		expect(notifications).toBeGreaterThan(cancelNotifications);
		expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
		previewMasks(f, []);
		const rejectNotifications = notifications;
		f.adapter.executeTimelineEdit = async () => {
			throw new Error("rejected mask preview");
		};
		await expect(f.editor.timeline.commitPreview()).rejects.toThrow(
			"rejected mask preview",
		);
		expect(notifications).toBeGreaterThan(rejectNotifications);
		expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.editor.command.historyLength).toBe(0);
		expect(f.editor.selection.getSnapshot()).toEqual(selected);
	} finally {
		unsubscribe();
		await f.dispose();
	}
});

test("pending mask commits keep stable visible overlays and do not erase a newer same-target drag", async () => {
	const f = await openFixture();
	const gate = deferAdapter(f);
	let pending: Promise<void> | undefined;
	try {
		const before = await f.session.snapshot();
		const first = [freeform()];
		first[0].params.strokeColor = "#111111";
		const second = [freeform()];
		second[0].params.strokeColor = "#222222";
		previewMasks(f, first);
		pending = f.editor.timeline.commitPreview();
		await gate.started;
		expect(f.editor.timeline.getPreviewElementPatches()).toHaveLength(1);
		expect(f.editor.timeline.getPreviewTracks()).toBe(
			f.editor.timeline.getPreviewTracks(),
		);
		expect(
			(f.editor.timeline.getPreviewTracks() as unknown as Scene["tracks"]).main
				.elements[0].masks,
		).toEqual(first);
		previewMasks(f, second);
		f.editor.selection.setSelectedElements({
			elements: [{ trackId: "source-main", elementId: "gauge" }],
		});
		const selected = f.editor.selection.getSnapshot();
		gate.release();
		await pending;
		expect<unknown>(f.editor.timeline.getPreviewElementPatches()).toEqual([
			{
				trackId: "source-main",
				elementId: "source-video",
				patch: { masks: second },
			},
		]);
		expect(
			(f.editor.timeline.getPreviewTracks() as unknown as Scene["tracks"]).main
				.elements[0].masks,
		).toEqual(second);
		expect(f.editor.timeline.getPreviewTracks()).toBe(
			f.editor.timeline.getPreviewTracks(),
		);
		expect(element(scene(await f.session.snapshot())).masks).toEqual(first);
		await f.editor.timeline.commitPreview();
		expect(element(scene(await f.session.snapshot())).masks).toEqual(second);
		await f.editor.command.undo();
		expect(element(scene(await f.session.snapshot())).masks).toEqual(first);
		expect(f.editor.selection.getSnapshot()).toEqual(selected);
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		expect(f.editor.selection.getSnapshot()).toEqual(selected);
	} finally {
		gate.release();
		if (pending) await pending.catch(() => undefined);
		await f.dispose();
	}
});

test("pending same-ID mask gestures stay qualified to their originating tracks", async () => {
	const f = await openFixture();
	const gate = deferAdapter(f);
	let pending: Promise<void> | undefined;
	try {
		const source = f.active();
		const first = [freeform()];
		const second: Mask[] = [
			{ id: "second", type: "plugin:mask", params: { text: "other track" } },
		];
		previewMasks(f, first);
		pending = f.editor.timeline.commitPreview();
		await gate.started;
		previewMasks(f, second, "duplicate-one");
		const preview =
			f.editor.timeline.getPreviewTracks() as unknown as Scene["tracks"];
		expect(preview.main.elements[0].masks).toEqual(first);
		expect(preview.overlay[0].elements[0].masks).toEqual(second);
		expect(preview.overlay[1]).toEqual(source.tracks.overlay[1]);
		gate.release();
		await pending;
		expect<unknown>(f.editor.timeline.getPreviewElementPatches()).toEqual([
			{
				trackId: "duplicate-one",
				elementId: "source-video",
				patch: { masks: second },
			},
		]);
		await f.editor.timeline.commitPreview();
		const after = scene(await f.session.snapshot());
		expect(element(after).masks).toEqual(first);
		expect(element(after, "duplicate-one").masks).toEqual(second);
		expect(after.tracks.overlay[1]).toEqual(source.tracks.overlay[1]);
	} finally {
		gate.release();
		if (pending) await pending.catch(() => undefined);
		await f.dispose();
	}
});

test("live and pending mask previews cannot leak into a different scene with identical target IDs", async () => {
	for (const inFlight of [false, true]) {
		const f = await openFixture();
		const originalGet = f.editor.scenes.getActiveScene;
		const originalGetOrNull = f.editor.scenes.getActiveSceneOrNull;
		const gate = deferAdapter(f);
		let pending: Promise<void> | undefined;
		try {
			const before = await f.session.snapshot();
			const other = f.active();
			other.id = "different-scene";
			element(other).name = "Independent scene";
			previewMasks(f, []);
			if (inFlight) {
				pending = f.editor.timeline.commitPreview();
				await gate.started;
			}
			f.editor.scenes.getActiveScene = () => other as unknown as TScene;
			f.editor.scenes.getActiveSceneOrNull = () => other as unknown as TScene;
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
			expect<unknown>(f.editor.timeline.getPreviewTracks()).toEqual(
				other.tracks,
			);
			if (pending) {
				gate.release();
				await pending.catch(() => undefined);
			} else await f.editor.timeline.commitPreview();
			expect(await f.session.snapshot()).toEqual(before);
			expect(f.commands).toHaveLength(0);
			expect(f.editor.command.historyLength).toBe(0);
		} finally {
			gate.release();
			if (pending) await pending.catch(() => undefined);
			f.editor.scenes.getActiveScene = originalGet;
			f.editor.scenes.getActiveSceneOrNull = originalGetOrNull;
			await f.dispose();
		}
	}
});

test("live and pending mask previews cannot survive detach and replacement adapter identity", async () => {
	for (const inFlight of [false, true]) {
		const f = await openFixture();
		const gate = deferAdapter(f);
		let pending: Promise<void> | undefined;
		try {
			const before = await f.session.snapshot();
			const source = f.active();
			previewMasks(f, []);
			if (inFlight) {
				pending = f.editor.timeline.commitPreview();
				await gate.started;
			}
			f.editor.scenes.attachHeadlessSession(null);
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
			const replacement = createHeadlessProjectAdapter(f.session);
			expect(replacement).not.toBe(f.adapter);
			f.editor.scenes.attachHeadlessSession(replacement);
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
			expect<unknown>(f.editor.timeline.getPreviewTracks()).toEqual(
				source.tracks,
			);
			if (pending) {
				gate.release();
				await pending.catch(() => undefined);
			} else await f.editor.timeline.commitPreview();
			expect(await f.session.snapshot()).toEqual(before);
			expect(f.commands).toHaveLength(0);
			expect(f.editor.command.historyLength).toBe(0);
		} finally {
			gate.release();
			if (pending) await pending.catch(() => undefined);
			await f.dispose();
		}
	}
});

test("updating an existing animated key retains its identity metadata handles and static baseline", async () => {
	const f = await openFixture(
		documentFixture((source) => {
			element(source).animations!["masks.mask.params.centerX"] = {
				keys: [
					{
						id: "curve-left",
						time: 0,
						value: 0,
						segmentToNext: "bezier",
						tangentMode: "broken",
						rightHandle: { dt: 20, dv: 0.1, handleOpaque: true },
						keyOpaque: [1, 2],
					},
					{
						id: "curve-right",
						time: 100,
						value: 0.2,
						segmentToNext: "linear",
						tangentMode: "flat",
						leftHandle: { dt: -20, dv: -0.1, handleOpaque: "retained" },
						keyOpaque: { retained: true },
					},
				],
				extrapolation: { before: "linear", after: "hold", future: true },
				channelOpaque: { retained: [null, "curve"] },
			};
		}),
	);
	try {
		const before = await f.session.snapshot();
		expect(
			(
				await apply(
					f,
					edit("existing-key", "params", {
						maskId: "mask",
						params: { centerX: 0.7 },
						localTime: 100,
						keyframeIds: { centerX: "unused-new-host-id" },
					}),
				)
			).status,
		).toBe("applied");
		const expected = structuredClone(scene(before));
		const keys = element(expected).animations!["masks.mask.params.centerX"]
			.keys as Json[];
		keys[1].value = 0.7;
		expectRawScenes(before, await f.session.snapshot(), expected);
	} finally {
		await f.dispose();
	}
});

test("static out-of-range baselines stay unchanged while animated geometry is sampled", async () => {
	const f = await openFixture(
		documentFixture((source) => {
			for (const key of ["centerY", "rotation", "scale"])
				delete element(source).animations![`masks.mask.params.${key}`];
			element(source).animations!["masks.mask.params.centerX"] = channel();
			Object.assign(mask(source).params, {
				path: [point("a", -0.25, 0), point("b", 0.25, 0)],
				centerX: 3,
				centerY: -4,
				rotation: 450,
				scale: 20,
				closed: false,
			});
		}),
	);
	try {
		const before = await f.session.snapshot();
		expect(
			(
				await apply(
					f,
					edit("static-baselines", "insert-point", {
						maskId: "mask",
						pointId: "static-midpoint",
						segmentIndex: 0,
						canvasPoint: { x: 120, y: -300 },
						bounds,
						localTime: 50,
					}),
				)
			).status,
		).toBe("applied");
		const expected = structuredClone(scene(before));
		mask(expected).params.path = [
			point("a", -0.25, 0),
			{
				id: "static-midpoint",
				x: 0,
				y: 0,
				inX: -0.125,
				inY: 0,
				outX: 0.125,
				outY: 0,
			},
			point("b", 0.25, 0),
		];
		expectGeometry(scene(await f.session.snapshot()), expected);
		expect(mask(scene(await f.session.snapshot())).params.centerX).toBe(3);
	} finally {
		await f.dispose();
	}
});

test("missing unsupported and empty manager actions preserve redo and selection while unrecorded params clear redo", async () => {
	const f = await openFixture();
	try {
		await f.editor.timeline.toggleMaskInverted(target);
		await f.editor.command.undo();
		f.editor.selection.setSelectedMaskPoints({
			selection: { ...target, pointIds: ["a"] },
		});
		const before = await f.session.snapshot();
		const selected = f.editor.selection.getSnapshot();
		await f.editor.timeline.removeMask({ ...target, maskId: "missing" });
		await f.editor.timeline.toggleMaskInverted({
			...target,
			elementId: "missing",
		});
		await f.editor.timeline.deleteFreeformMaskPoints({
			...target,
			pointIds: [],
		});
		await f.editor.timeline.deleteFreeformMaskPoints({
			...target,
			pointIds: ["missing"],
		});
		await f.editor.timeline.insertFreeformMaskPoint({
			...target,
			maskId: "other",
			segmentIndex: 0,
			canvasPoint: { x: 1, y: 2 },
			bounds,
			localTime: time(50),
		});
		await f.editor.timeline.appendFreeformMaskPoint({
			...target,
			maskId: "other",
			canvasPoint: { x: 1, y: 2 },
			bounds,
			localTime: time(50),
		});
		await f.editor.timeline.updateMaskParams({
			...target,
			elementId: "gauge",
			params: { feather: 5 },
			localTime: time(50),
		});
		await f.editor.timeline.updateMaskParams({
			...target,
			params: {},
			localTime: time(50),
		});
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.commands).toHaveLength(1);
		expect(f.editor.command.historyLength).toBe(0);
		expect(f.editor.command.canRedo()).toBe(true);
		expect(f.editor.selection.getSnapshot()).toEqual(selected);
		await f.editor.timeline.updateMaskParams({
			...target,
			params: { strokeColor: "#abcdef" },
			localTime: time(50),
			pushHistory: false,
		});
		expect(mask(scene(await f.session.snapshot())).params.strokeColor).toBe(
			"#abcdef",
		);
		expect(f.editor.command.historyLength).toBe(0);
		expect(f.editor.command.canRedo()).toBe(false);
		expect(f.editor.selection.getSnapshot()).toEqual(selected);
	} finally {
		await f.dispose();
	}
});

test("point geometry rejects string paths and malformed point arrays without document or selection mutation", async () => {
	for (const invalidPath of [
		'[{"id":"a","x":0,"y":0}]',
		[{ id: "a", x: 0, y: 0, inX: 0, inY: 0, outX: "invalid", outY: 0 }],
	]) {
		const f = await openFixture(
			documentFixture((source) => {
				mask(source).params.path = invalidPath as unknown as Point[];
			}),
		);
		try {
			f.editor.selection.setSelectedElements({
				elements: [{ trackId: "source-main", elementId: "gauge" }],
			});
			const before = await f.session.snapshot();
			const selected = f.editor.selection.getSnapshot();
			expect(
				(
					await apply(
						f,
						edit("invalid-array-path", "append-point", {
							maskId: "mask",
							pointId: "not-inserted",
							canvasPoint: { x: 100, y: 100 },
							bounds,
							localTime: 50,
						}),
					)
				).status,
			).toBe("failed");
			expect(await f.session.snapshot()).toEqual(before);
			expect(f.editor.selection.getSnapshot()).toEqual(selected);
			expect(f.editor.command.historyLength).toBe(0);
			expect((await f.session.undoEdit()).status).not.toBe("applied");
		} finally {
			await f.dispose();
		}
	}
});

test("a newer animated drag keeps its own captured time and key identity after an earlier pending params commit", async () => {
	const f = await openFixture();
	const gate = deferAdapter(f);
	let pending: Promise<void> | undefined;
	try {
		f.editor.timeline.previewMaskParams({
			...target,
			params: { centerX: 0.4 },
			localTime: time(50),
		});
		pending = f.editor.timeline.commitPreview();
		await gate.started;
		f.editor.timeline.previewMaskParams({
			...target,
			params: { centerX: 0.6 },
			localTime: time(75),
		});
		expect(f.editor.timeline.getPreviewTracks()).toBe(
			f.editor.timeline.getPreviewTracks(),
		);
		gate.release();
		await pending;
		expect(f.editor.timeline.getPreviewElementPatches()).toHaveLength(1);
		await f.editor.timeline.commitPreview();
		const wire = f.commands as unknown as Array<{
			payload: {
				operations: Array<{
					payload: {
						action: string;
						localTime: number;
						params: Json;
						keyframeIds: Record<string, string>;
					};
				}>;
			};
		}>;
		expect(wire).toHaveLength(2);
		const first = wire[0].payload.operations[0].payload;
		const second = wire[1].payload.operations[0].payload;
		expect(first).toMatchObject({
			action: "params",
			localTime: 50,
			params: { centerX: 0.4 },
		});
		expect(second).toMatchObject({
			action: "params",
			localTime: 75,
			params: { centerX: 0.6 },
		});
		expect(first.keyframeIds.centerX).not.toBe(second.keyframeIds.centerX);
		const keys = element(scene(await f.session.snapshot())).animations![
			"masks.mask.params.centerX"
		].keys as Json[];
		expect(keys).toContainEqual({
			id: first.keyframeIds.centerX,
			time: 50,
			value: 0.4,
			segmentToNext: "linear",
			tangentMode: "flat",
		});
		expect(keys).toContainEqual({
			id: second.keyframeIds.centerX,
			time: 75,
			value: 0.6,
			segmentToNext: "linear",
			tangentMode: "flat",
		});
		expect(mask(scene(await f.session.snapshot())).params.centerX).toBe(0);
		expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
	} finally {
		gate.release();
		if (pending) await pending.catch(() => undefined);
		await f.dispose();
	}
});

function queuedSegmentsDocument() {
	return documentFixture((source) => {
		mask(source).params.closed = false;
		mask(source).params.path = [
			point("a", -0.4, -0.2),
			point("b", 0.4, -0.2),
			point("c", 0.4, 0.2),
			point("d", -0.4, 0.2),
		];
	});
}

test("queued inserts on different segments retain original endpoint identities despite the first insertion shifting indices", async () => {
	const f = await openFixture(queuedSegmentsDocument());
	const gate = deferAdapter(f);
	let first: Promise<void> | undefined;
	let second: Promise<void> | undefined;
	try {
		const before = await f.session.snapshot();
		first = f.editor.timeline.insertFreeformMaskPoint({
			...target,
			segmentIndex: 0,
			segmentStartPointId: "a",
			segmentEndPointId: "b",
			canvasPoint: { x: 120, y: 80 },
			bounds,
			localTime: time(50),
		});
		await gate.started;
		second = f.editor.timeline.insertFreeformMaskPoint({
			...target,
			segmentIndex: 1,
			segmentStartPointId: "b",
			segmentEndPointId: "c",
			canvasPoint: { x: 200, y: 100 },
			bounds,
			localTime: time(50),
		});
		gate.release();
		await Promise.all([first, second]);
		expect(f.commands).toHaveLength(2);
		const commands = f.commands as unknown as Array<{
			payload: {
				pointId: string;
				segmentIndex: number;
				segmentStartPointId: string;
				segmentEndPointId: string;
			};
		}>;
		expect(commands[0].payload).toMatchObject({
			segmentIndex: 0,
			segmentStartPointId: "a",
			segmentEndPointId: "b",
		});
		expect(commands[1].payload).toMatchObject({
			segmentIndex: 1,
			segmentStartPointId: "b",
			segmentEndPointId: "c",
		});
		const firstId = commands[0].payload.pointId;
		const secondId = commands[1].payload.pointId;
		expect(firstId).not.toBe(secondId);
		const expected = structuredClone(scene(before));
		mask(expected).params.path = [
			point("a", -0.4, -0.2),
			{ id: firstId, x: 0, y: -0.2, inX: -0.2, inY: 0, outX: 0.2, outY: 0 },
			point("b", 0.4, -0.2),
			{ id: secondId, x: 0.4, y: 0, inX: 0, inY: -0.1, outX: 0, outY: 0.1 },
			point("c", 0.4, 0.2),
			point("d", -0.4, 0.2),
		];
		const after = await f.session.snapshot();
		expect(mask(scene(after)).params.path?.map((entry) => entry.id)).toEqual([
			"a",
			firstId,
			"b",
			secondId,
			"c",
			"d",
		]);
		expectGeometry(scene(after), expected);
		expect(after.revision.counter).toBe(before.revision.counter + 2);
		expect(f.editor.command.historyLength).toBe(2);
		await f.editor.command.undo();
		const firstOnly = structuredClone(expected);
		mask(firstOnly).params.path = mask(firstOnly).params.path!.filter(
			(entry) => entry.id !== secondId,
		);
		expectGeometry(scene(await f.session.snapshot()), firstOnly);
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		await f.editor.command.redo();
		await f.editor.command.redo();
		expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
	} finally {
		gate.release();
		if (first) await first.catch(() => undefined);
		if (second) await second.catch(() => undefined);
		await f.dispose();
	}
});

test("canonical insertion rejects a captured endpoint pair that is no longer adjacent without partial mutation or history", async () => {
	const f = await openFixture(queuedSegmentsDocument());
	try {
		const original = await f.session.snapshot();
		expect(
			(
				await apply(
					f,
					edit("split-original-pair", "insert-point", {
						maskId: "mask",
						pointId: "first-split",
						segmentIndex: 0,
						segmentStartPointId: "a",
						segmentEndPointId: "b",
						canvasPoint: { x: 120, y: 80 },
						bounds,
						localTime: 50,
					}),
				)
			).status,
		).toBe("applied");
		const split = await f.session.snapshot();
		const selected = f.editor.selection.getSnapshot();
		expect(mask(scene(split)).params.path?.map((entry) => entry.id)).toEqual([
			"a",
			"first-split",
			"b",
			"c",
			"d",
		]);
		expect(
			(
				await apply(
					f,
					edit("reject-nonadjacent-pair", "insert-point", {
						maskId: "mask",
						pointId: "must-not-appear",
						segmentIndex: 0,
						segmentStartPointId: "a",
						segmentEndPointId: "b",
						canvasPoint: { x: 120, y: 80 },
						bounds,
						localTime: 50,
					}),
				)
			).status,
		).toBe("failed");
		expect(await f.session.snapshot()).toEqual(split);
		expect(f.editor.selection.getSnapshot()).toEqual(selected);
		expect(f.editor.command.historyLength).toBe(0);
		expect((await f.session.undoEdit()).status).toBe("applied");
		expect((await f.session.snapshot()).scenes).toEqual(original.scenes);
		expect((await f.session.redoEdit()).status).toBe("applied");
		expect((await f.session.snapshot()).scenes).toEqual(split.scenes);
	} finally {
		await f.dispose();
	}
});

test("pending insert and delete preserve newer user element or point selection at completion and through undo redo", async () => {
	for (const action of ["insert", "delete"] as const) {
		const f = await openFixture();
		const gate = deferAdapter(f);
		let pending: Promise<void> | undefined;
		try {
			f.editor.selection.setSelectedElements({
				elements: [{ trackId: target.trackId, elementId: target.elementId }],
			});
			f.editor.selection.setSelectedMaskPoints({
				selection: { ...target, pointIds: ["b"] },
			});
			const originalSelection = f.editor.selection.getSnapshot();
			const before = await f.session.snapshot();
			pending =
				action === "insert"
					? f.editor.timeline.insertFreeformMaskPoint({
							...target,
							segmentIndex: 0,
							segmentStartPointId: "a",
							segmentEndPointId: "b",
							canvasPoint: { x: 120, y: 130 },
							bounds,
							localTime: time(50),
						})
					: f.editor.timeline.deleteFreeformMaskPoints({
							...target,
							pointIds: ["b"],
						});
			await gate.started;
			if (action === "insert")
				f.editor.selection.setSelectedElements({
					elements: [{ trackId: "source-main", elementId: "gauge" }],
				});
			else
				f.editor.selection.setSelectedMaskPoints({
					selection: { ...target, pointIds: ["c"] },
				});
			const newerSelection = f.editor.selection.getSnapshot();
			expect(newerSelection).not.toEqual(originalSelection);
			gate.release();
			await pending;
			const after = await f.session.snapshot();
			expect(after.revision.counter).toBe(before.revision.counter + 1);
			expect(mask(scene(after)).params.path).toHaveLength(
				action === "insert" ? 4 : 2,
			);
			expect(element(scene(after)).animations).toEqual(
				element(scene(before)).animations,
			);
			expect(f.editor.selection.getSnapshot()).toEqual(newerSelection);
			expect(f.editor.command.historyLength).toBe(1);
			await f.editor.command.undo();
			expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
			expect(f.editor.selection.getSnapshot()).toEqual(newerSelection);
			await f.editor.command.redo();
			expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
			expect(f.editor.selection.getSnapshot()).toEqual(newerSelection);
		} finally {
			gate.release();
			if (pending) await pending.catch(() => undefined);
			await f.dispose();
		}
	}
});

test("a removed mask aborts simultaneous parameter preview settlement instead of partially committing", async () => {
	const f = await openFixture();
	const gate = deferAdapter(f);
	let pending: Promise<void> | undefined;
	try {
		f.editor.timeline.previewMaskParams({
			...target,
			params: { centerX: 0.4 },
			localTime: time(50),
		});
		f.editor.timeline.previewElements({
			updates: [
				{
					trackId: "source-main",
					elementId: "gauge",
					updates: { params: { opacity: 0.2 } },
				},
			],
		});
		pending = f.editor.timeline.commitPreview();
		await gate.started;
		expect(
			(
				await apply(
					f,
					edit("removed-before-preview", "remove", { maskId: "mask" }),
				)
			).status,
		).toBe("applied");
		const afterRemoval = await f.session.snapshot();
		gate.release();
		await pending;
		expect(await f.session.snapshot()).toEqual(afterRemoval);
		expect(f.editor.command.historyLength).toBe(0);
	} finally {
		gate.release();
		await pending?.catch(() => undefined);
		await f.dispose();
	}
});
