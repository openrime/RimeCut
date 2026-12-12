import { describe, expect, test } from "bun:test";
import {
	executeTimelineEditJson,
	executeProjectTransactionJson,
	reapplyProjectDocumentDeltaJson,
} from "rimecut-wasm";
import {
	createInMemoryEngine,
	type EditOutcome,
	type HeadlessSession,
	type ProjectDocument,
	type TimelineEditCommand,
	type ProjectTransactionOutcome,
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
import {
	buildAnimationDescriptor,
	type PreviewAnimationIntent,
} from "@/lib/headless/animation-intents";
import { effectsRegistry } from "@/lib/effects/registry";
import { graphicsRegistry } from "@/lib/graphics/registry";
import type { EffectDefinition } from "@/lib/effects/types";
import type { GraphicDefinition } from "@/lib/graphics/types";
import type {
	TScene,
	TimelineElement,
	VideoElement,
	GraphicElement,
} from "@/lib/timeline";
import type { ScalarAnimationChannel } from "@/lib/animation/types";
import { mediaTime } from "@/lib/wasm";
import type { MediaTime } from "@/lib/wasm";
import seed from "../../../../../../packages/api/__tests__/fixtures/timeline-edit-conformance.golden.json";

type Json = Record<string, unknown>;
type RawElement = Json & {
	id: string;
	type: string;
	params: Json;
	definitionId?: string;
	retime?: Json;
	animations?: Record<string, Json>;
	effects?: Array<Json & { id: string; type: string; params: Json }>;
};
type RawTrack = Json & { id: string; elements: RawElement[] };
type RawScene = Json & {
	id: string;
	tracks: { main: RawTrack; overlay: RawTrack[]; audio: RawTrack[] };
};
type Deferred = {
	started: Promise<void>;
	release: () => void;
	enter: () => Promise<void>;
};

const target = { trackId: "source-main", elementId: "source-video" };
const time = (ticks: number) => mediaTime({ ticks });

function defer(): Deferred {
	let begin: (() => void) | undefined;
	let resolve: (() => void) | undefined;
	const started = new Promise<void>((value) => {
		begin = value;
	});
	const gate = new Promise<void>((value) => {
		resolve = value;
	});
	return {
		started,
		release: () => resolve?.(),
		enter: async () => {
			begin?.();
			await gate;
		},
	};
}

function scene(document: ProjectDocument, id = "linked"): RawScene {
	const ref = document.scenes.find((entry) => entry.sceneId === id);
	if (!ref) throw new Error(`missing scene ${id}`);
	const payload = ref.payload as Json;
	return (payload.scenePayload ?? payload) as RawScene;
}

function track(value: RawScene, id = target.trackId): RawTrack {
	const found = [
		value.tracks.main,
		...value.tracks.overlay,
		...value.tracks.audio,
	].find((candidate) => candidate.id === id);
	if (!found) throw new Error(`missing track ${id}`);
	return found;
}

function element(
	value: RawScene,
	trackId = target.trackId,
	elementId = target.elementId,
): RawElement {
	const found = track(value, trackId).elements.find(
		(candidate) => candidate.id === elementId,
	);
	if (!found) throw new Error(`missing ${trackId}/${elementId}`);
	return found;
}

function channel(left = 0, right = 0.2): ScalarAnimationChannel {
	return {
		keys: [
			{
				id: "left",
				time: time(0),
				value: left,
				segmentToNext: "linear",
				tangentMode: "flat",
			},
			{
				id: "right",
				time: time(100),
				value: right,
				segmentToNext: "linear",
				tangentMode: "flat",
			},
		],
		extrapolation: { before: "hold", after: "hold" },
	};
}

function documentFixture(change?: (source: RawScene) => void): ProjectDocument {
	const base = structuredClone(seed.seed) as ProjectDocument;
	const source: VideoElement = {
		id: target.elementId,
		type: "video",
		name: "Animated source",
		mediaId: "source-media",
		startTime: time(1000),
		duration: time(240000),
		trimStart: time(0),
		trimEnd: time(0),
		sourceDuration: time(240000),
		params: {
			opacity: 0.6,
			volume: -3,
			"transform.positionX": 10,
			"transform.positionY": 20,
			"transform.rotate": 5,
			custom: "retained",
		},
		retime: { mode: "constant", rate: 1, maintainPitch: true },
		animations: {
			opacity: channel(0.6, 0.8),
			"transform.positionX": channel(10, 20),
		},
		effects: [
			{
				id: "dynamic-effect",
				type: "preview-dynamic-effect",
				enabled: true,
				params: { number: 1, choice: "cold", toggle: false, tint: "#112233" },
			},
		],
	};
	const graphic: GraphicElement = {
		id: "dynamic-graphic",
		type: "graphic",
		name: "Dynamic graphic",
		definitionId: "preview-dynamic-graphic",
		startTime: time(0),
		duration: time(240000),
		trimStart: time(0),
		trimEnd: time(0),
		params: { number: 2, choice: "warm", toggle: true, tint: "#445566" },
	};
	const domainScene: TScene = {
		id: "linked",
		name: "Animation source",
		isMain: false,
		order: 1,
		bookmarks: [],
		createdAt: new Date("2026-01-01T00:00:00.000Z"),
		updatedAt: new Date("2026-01-01T00:00:00.000Z"),
		tracks: {
			main: {
				id: target.trackId,
				type: "video",
				name: "Main",
				hidden: false,
				muted: false,
				elements: [source],
			},
			overlay: [
				{
					id: "same-id-track",
					type: "video",
					name: "Same ID",
					hidden: false,
					muted: false,
					elements: [
						{ ...structuredClone(source), name: "Same ID on other track" },
					],
				},
				{
					id: "graphic-track",
					type: "graphic",
					name: "Graphics",
					hidden: false,
					elements: [graphic],
				},
			],
			audio: [],
		},
	};
	const linked = JSON.parse(JSON.stringify(domainScene)) as RawScene;
	change?.(linked);
	const main = structuredClone(linked);
	Object.assign(main, { id: "main", name: "Main", isMain: true, order: 0 });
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
				scenePayload: value,
			},
		})),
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
	pauseNext: () => Deferred;
	dispose: () => Promise<void>;
}

async function openFixture({
	document = documentFixture(),
}: {
	document?: ProjectDocument;
} = {}): Promise<Fixture> {
	const commands: TimelineEditCommand[] = [];
	const outcomes: EditOutcome[] = [];
	let nextGate: Deferred | undefined;
	const session = await createInMemoryEngine({
		projectTransactionExecutor: async (draft, payload) =>
			JSON.parse(
				executeProjectTransactionJson(
					JSON.stringify(draft),
					JSON.stringify(payload),
				),
			) as ProjectTransactionOutcome,
		projectTransactionHistoryExecutor: async (draft, delta, direction) =>
			JSON.parse(
				reapplyProjectDocumentDeltaJson(
					JSON.stringify(draft),
					JSON.stringify(delta),
					direction,
				),
			) as ProjectTransactionOutcome,
		editExecutor: async (draft, command) => {
			commands.push(structuredClone(command));
			const gate = nextGate;
			nextGate = undefined;
			if (gate) await gate.enter();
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
		playback: {
			getCurrentTime: () => playhead,
			seek: ({ time: next }: { time: MediaTime }) => {
				playhead = next;
			},
		},
	});
	Object.assign(editor, {
		scenes: new ScenesManager(editor),
		selection: new SelectionManager(editor),
		command: new CommandManager(editor),
		timeline: new TimelineManager(editor),
	});
	editor.scenes.initializeScenes({
		scenes: document.scenes.map((entry) => {
			const projection = JSON.parse(
				JSON.stringify(scene(document, entry.sceneId)),
			) as TScene;
			return {
				...projection,
				createdAt: new Date(projection.createdAt),
				updatedAt: new Date(projection.updatedAt),
			};
		}),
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
			JSON.parse(JSON.stringify(editor.scenes.getActiveScene())) as RawScene,
		pauseNext: () => {
			nextGate = defer();
			return nextGate;
		},
		seek: (ticks) => {
			playhead = time(ticks);
		},
		dispose: async () => {
			editor.scenes.attachHeadlessSession(null);
			await session.dispose();
		},
	};
}

type LocalIntent<I> = I extends PreviewAnimationIntent
	? Omit<I, "kind" | "trackId" | "elementId"> &
			Partial<Pick<I, "trackId" | "elementId">>
	: never;

function animationIntent(
	intent: LocalIntent<Extract<PreviewAnimationIntent, { kind: "animation" }>>,
): PreviewAnimationIntent {
	return { kind: "animation", ...target, ...intent } as PreviewAnimationIntent;
}

function retimeIntent(
	intent: LocalIntent<Extract<PreviewAnimationIntent, { kind: "retime" }>>,
): PreviewAnimationIntent {
	return { kind: "retime", ...target, ...intent } as PreviewAnimationIntent;
}

function preview(
	f: Fixture,
	intents: readonly PreviewAnimationIntent[],
	updates: readonly {
		trackId: string;
		elementId: string;
		updates: Partial<TimelineElement>;
	}[] = [],
): void {
	f.editor.timeline.previewAnimationIntents({ intents, updates });
}

function operations(
	command: TimelineEditCommand,
): Array<{ kind: string; payload: Json }> {
	if (command.kind !== "timeline.batch")
		throw new Error("expected semantic batch");
	for (const { payload } of command.payload.operations) {
		expect(payload).not.toHaveProperty("animations");
		expect(payload).not.toHaveProperty("retime");
		expect(payload).not.toHaveProperty("tracks");
	}
	return [...command.payload.operations];
}

function onlyOperation(f: Fixture): { kind: string; payload: Json } {
	expect(f.commands).toHaveLength(1);
	const result = operations(f.commands[0]);
	expect(result).toHaveLength(1);
	return result[0];
}

function registerDynamicDefinitions(): void {
	const effect: EffectDefinition = {
		type: "preview-dynamic-effect",
		name: "Preview dynamic effect",
		category: "color",
		keywords: [],
		params: [
			{ key: "number", label: "Number", type: "number", default: 0, step: 1 },
			{
				key: "choice",
				label: "Choice",
				type: "select",
				default: "cold",
				options: [
					{ value: "cold", label: "Cold" },
					{ value: "warm", label: "Warm" },
				],
			},
			{ key: "toggle", label: "Toggle", type: "boolean", default: false },
			{ key: "tint", label: "Tint", type: "color", default: "#000000" },
		],
		renderer: { passes: [] },
	};
	effectsRegistry.register(effect.type, effect);
	const graphic: GraphicDefinition = {
		id: "preview-dynamic-graphic",
		name: "Preview dynamic graphic",
		keywords: [],
		params: effect.params,
		render: () => undefined,
	};
	graphicsRegistry.register(graphic.id, graphic);
}

function expectRestoredDocument(
	actual: ProjectDocument,
	expected: ProjectDocument,
): void {
	const { revision: actualRevision, ...actualDocument } = actual;
	const { revision: expectedRevision, ...expectedDocument } = expected;
	expect(actualDocument).toEqual(expectedDocument);
	expect(actualRevision.counter).toBeGreaterThan(expectedRevision.counter);
}

describe("production TimelineManager animation previews with real Rust Session history", () => {
	test("property previews preserve first captured absolute time and key identity while no-key and outside edits change only base", async () => {
		const f = await openFixture();
		try {
			const before = await f.session.snapshot();
			preview(
				f,
				[
					animationIntent({
						action: "property-value",
						propertyPath: "opacity",
						capturedTime: 1050,
						value: 0.4,
						keyframeId: "opacity-gesture",
						gestureToken: "opacity-gesture",
					}),
				],
				[{ ...target, updates: { params: { opacity: 0.4 } } }],
			);
			f.seek(50_000);
			preview(
				f,
				[
					animationIntent({
						action: "property-value",
						propertyPath: "opacity",
						capturedTime: 50_000,
						value: 0.5,
						keyframeId: "opacity-gesture",
						gestureToken: "opacity-gesture",
					}),
				],
				[{ ...target, updates: { params: { opacity: 0.5 } } }],
			);
			expect(await f.session.snapshot()).toEqual(before);
			await f.editor.timeline.commitPreview();
			expect(onlyOperation(f)).toMatchObject({
				kind: "timeline.edit-animation",
				payload: {
					action: "property-value",
					propertyPath: "opacity",
					capturedTime: 1050,
					keyframeId: "opacity-gesture",
					value: 0.5,
				},
			});
			const after = await f.session.snapshot();
			expect(element(scene(after)).params).toEqual(
				element(scene(before)).params,
			);
			expect(
				(element(scene(after)).animations?.opacity as Json).keys,
			).toContainEqual(
				expect.objectContaining({
					id: "opacity-gesture",
					time: 50,
					value: 0.5,
				}),
			);
			expect(after.revision.counter).toBe(before.revision.counter + 1);
			expect(f.editor.command.historyLength).toBe(1);
			await f.editor.command.undo();
			expectRestoredDocument(await f.session.snapshot(), before);
			await f.editor.command.redo();
			expectRestoredDocument(await f.session.snapshot(), after);
		} finally {
			await f.dispose();
		}
		for (const entry of [
			{ propertyPath: "volume", capturedTime: 1030, value: -9 },
			{ propertyPath: "opacity", capturedTime: 999, value: 0.3 },
		]) {
			const staticFixture = await openFixture();
			try {
				const before = await staticFixture.session.snapshot();
				preview(
					staticFixture,
					[
						animationIntent({
							action: "property-value",
							...entry,
							gestureToken: "base",
						}),
					],
					[
						{
							...target,
							updates: { params: { [entry.propertyPath]: entry.value } },
						},
					],
				);
				expect(await staticFixture.session.snapshot()).toEqual(before);
				await staticFixture.editor.timeline.commitPreview();
				const after = await staticFixture.session.snapshot();
				expect(element(scene(after)).params).toEqual({
					...element(scene(before)).params,
					[entry.propertyPath]: entry.value,
				});
				expect(element(scene(after)).animations).toEqual(
					element(scene(before)).animations,
				);
				expect(onlyOperation(staticFixture).payload.keyframeId).toEqual(
					expect.any(String),
				);
				expect(staticFixture.editor.command.historyLength).toBe(1);
			} finally {
				await staticFixture.dispose();
			}
		}
	});

	test("targeted parameter previews keep sibling params from the gesture baseline", async () => {
		const f = await openFixture();
		try {
			const before = await f.session.snapshot();
			const beforeParams = element(scene(before)).params;
			// A per-field control sends only its own channel. The preview must
			// merge that delta over the canonical baseline instead of replacing
			// `params` with a single key (which would drop every sibling) or
			// trusting a potentially stale React snapshot.
			preview(
				f,
				[
					animationIntent({
						action: "property-value",
						propertyPath: "volume",
						capturedTime: 1050,
						value: -9,
						gestureToken: "volume-gesture",
					}),
				],
				[{ ...target, updates: { params: { volume: -9 } } }],
			);

			const patch = f.editor.timeline
				.getPreviewElementPatches()
				.find(({ elementId }) => elementId === target.elementId);
			expect(patch?.patch.params).toEqual({
				...beforeParams,
				volume: -9,
			});

			await f.editor.timeline.commitPreview();
			const after = await f.session.snapshot();
			expect(element(scene(after)).params).toEqual({
				...beforeParams,
				volume: -9,
			});
			// A committed gesture must not leave a whole-params overlay behind
			// for the next worker render (the stale-overlay symptom).
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
			expect(f.editor.command.historyLength).toBe(1);
		} finally {
			await f.dispose();
		}
	});

	test("sequential targeted commits leave no preview overlay and one history entry each", async () => {
		const f = await openFixture();
		try {
			const before = await f.session.snapshot();
			const beforeParams = element(scene(before)).params;
			const propertyPath = "transform.positionY";
			const show = (value: number, capturedTime: number) =>
				preview(
					f,
					[
						animationIntent({
							action: "property-value",
							propertyPath,
							capturedTime,
							value,
							gestureToken: `position-${capturedTime}-${value}`,
						}),
					],
					[
						{
							...target,
							updates: { params: { [propertyPath]: value } },
						},
					],
				);
			const currentParams = async () =>
				element(scene(await f.session.snapshot())).params;

			// Preview is transient: canonical state and history do not change.
			show(360, 1050);
			expect(f.editor.timeline.getPreviewElementPatches()).toHaveLength(1);
			expect((await f.session.snapshot()).revision.counter).toBe(
				before.revision.counter,
			);

			await f.editor.timeline.commitPreview();
			expect(await currentParams()).toEqual({
				...beforeParams,
				[propertyPath]: 360,
			});
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
			expect(f.editor.command.historyLength).toBe(1);

			// Reset path, then repeated ±turn jumps: every commit is one history
			// entry and never reads a stale overlay/canonical value.
			show(0, 1050);
			await f.editor.timeline.commitPreview();
			show(360, 1050);
			await f.editor.timeline.commitPreview();
			show(720, 1050);
			await f.editor.timeline.commitPreview();

			expect(await currentParams()).toEqual({
				...beforeParams,
				[propertyPath]: 720,
			});
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
			expect(f.editor.command.historyLength).toBe(4);

			// Projection/static edits discard an abandoned targeted preview
			// before writing canonical params; the old overlay must not survive.
			show(-90, 1050);
			expect(f.editor.timeline.getPreviewElementPatches()).toHaveLength(1);
			f.editor.timeline.discardPreviewForElement({
				elementId: target.elementId,
			});
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
			expect(await currentParams()).toEqual({
				...beforeParams,
				[propertyPath]: 720,
			});
		} finally {
			await f.dispose();
		}
	});

	test("rapid consecutive targeted commits keep the last value and leave no overlay", async () => {
		const f = await openFixture();
		try {
			const before = await f.session.snapshot();
			const beforeParams = element(scene(before)).params;
			const propertyPath = "transform.positionY";

			// Mirrors clicking a second ±turn button before the first commit's
			// Session dispatch resolves: the new gesture clears only uncommitted
			// previews, the pending command keeps its own snapshot.
			preview(
				f,
				[
					animationIntent({
						action: "property-value",
						propertyPath,
						capturedTime: 1050,
						value: 360,
						gestureToken: "rapid-360",
					}),
				],
				[
					{
						...target,
						updates: { params: { [propertyPath]: 360 } },
					},
				],
			);
			const first = f.editor.timeline.commitPreview();
			f.editor.timeline.discardPreviewForElement({
				elementId: target.elementId,
			});
			preview(
				f,
				[
					animationIntent({
						action: "property-value",
						propertyPath,
						capturedTime: 1050,
						value: 720,
						gestureToken: "rapid-720",
					}),
				],
				[
					{
						...target,
						updates: { params: { [propertyPath]: 720 } },
					},
				],
			);
			const second = f.editor.timeline.commitPreview();
			await Promise.all([first, second]);

			expect(element(scene(await f.session.snapshot())).params).toEqual({
				...beforeParams,
				[propertyPath]: 720,
			});
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
			expect(f.editor.command.historyLength).toBe(2);
		} finally {
			await f.dispose();
		}
	});

	test("targeted preview discard leaves other elements' previews intact", async () => {
		const f = await openFixture();
		try {
			preview(
				f,
				[
					animationIntent({
						action: "property-value",
						propertyPath: "volume",
						capturedTime: 1050,
						value: -9,
						gestureToken: "target-gesture",
					}),
				],
				[{ ...target, updates: { params: { volume: -9 } } }],
			);
			f.editor.timeline.previewElements({
				updates: [
					{
						trackId: "graphic-track",
						elementId: "dynamic-graphic",
						updates: { params: { number: 5 } },
					},
				],
			});
			expect(
				f.editor.timeline
					.getPreviewElementPatches()
					.map(({ elementId }) => elementId)
					.sort(),
			).toEqual(["dynamic-graphic", target.elementId]);

			f.editor.timeline.discardPreviewForElement({
				elementId: target.elementId,
			});
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([
				expect.objectContaining({
					elementId: "dynamic-graphic",
					patch: { params: { number: 5 } },
				}),
			]);

			f.editor.timeline.discardPreviewForElement({
				elementId: "dynamic-graphic",
			});
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
		} finally {
			await f.dispose();
		}
	});

	test("cancelled semantic preview is a full no-op and a new gesture commits a fresh captured action without consuming redo", async () => {
		const f = await openFixture();
		try {
			await f.editor.timeline.editAnimationIntents({
				edits: [
					{
						kind: "animation",
						...target,
						action: "upsert",
						propertyPath: "opacity",
						time: 25,
						value: 0.3,
						keyframeId: "history-seed",
					},
				],
			});
			await f.editor.command.undo();
			expect(f.editor.command.canRedo()).toBe(true);
			const before = await f.session.snapshot();
			preview(
				f,
				[
					animationIntent({
						action: "property-value",
						propertyPath: "opacity",
						capturedTime: 1060,
						value: 0.2,
						gestureToken: "cancelled-gesture",
					}),
				],
				[{ ...target, updates: { params: { opacity: 0.2 } } }],
			);
			f.editor.timeline.discardPreview();
			expect(await f.session.snapshot()).toEqual(before);
			expect(f.editor.command.canRedo()).toBe(true);
			f.seek(1090);
			preview(
				f,
				[
					animationIntent({
						action: "property-value",
						propertyPath: "opacity",
						capturedTime: 1090,
						value: 0.9,
						gestureToken: "new-gesture",
					}),
				],
				[{ ...target, updates: { params: { opacity: 0.9 } } }],
			);
			await f.editor.timeline.commitPreview();
			const op = operations(f.commands.at(-1)!)[0];
			expect(op.payload).toMatchObject({ capturedTime: 1090, value: 0.9 });
			expect(op.payload.keyframeId).toEqual(expect.any(String));
			expect(op.payload.keyframeId).not.toBe("history-seed");
			const after = await f.session.snapshot();
			expect(
				(element(scene(after)).animations?.opacity as Json).keys,
			).toContainEqual(
				expect.objectContaining({
					id: op.payload.keyframeId,
					time: 90,
					value: 0.9,
				}),
			);
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
			expect(f.editor.command.historyLength).toBe(1);
		} finally {
			await f.dispose();
		}
	});

	test("overlapping pending same-target gestures retain newer overlay and commit frozen qualified animation and retime intents exactly once", async () => {
		const f = await openFixture();
		const gate = f.pauseNext();
		let pending: Promise<void> | undefined;
		try {
			const before = await f.session.snapshot();
			preview(
				f,
				[
					animationIntent({
						action: "property-value",
						propertyPath: "opacity",
						capturedTime: 1050,
						value: 0.1,
						keyframeId: "old-opacity",
						gestureToken: "old",
					}),
				],
				[{ ...target, updates: { params: { opacity: 0.1 } } }],
			);
			pending = f.editor.timeline.commitPreview();
			await Promise.race([
				gate.started,
				pending.then(() => {
					throw new Error("Commit completed before executor gate");
				}),
			]);
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([
				expect.objectContaining({
					trackId: target.trackId,
					elementId: target.elementId,
					patch: expect.objectContaining({
						params: expect.objectContaining({ opacity: 0.1 }),
					}),
				}),
			]);
			f.seek(1090);
			preview(
				f,
				[
					animationIntent({
						action: "property-value",
						propertyPath: "opacity",
						capturedTime: 1090,
						value: 0.8,
						keyframeId: "new-opacity",
						gestureToken: "new",
					}),
					retimeIntent({
						action: "upsert-point",
						time: 90000,
						sourceTime: 9000,
						value: 1.8,
						keyframeId: "new-retime",
						gestureToken: "new",
					}),
				],
				[
					{
						...target,
						updates: {
							params: { opacity: 0.8 },
							retime: { mode: "curve", points: [] },
						},
					},
				],
			);
			f.seek(150_000);
			preview(
				f,
				[
					animationIntent({
						action: "property-value",
						propertyPath: "opacity",
						capturedTime: 150000,
						value: 0.9,
						keyframeId: "new-opacity",
						gestureToken: "new",
					}),
					retimeIntent({
						action: "upsert-point",
						time: 150000,
						sourceTime: 15000,
						value: 2,
						keyframeId: "new-retime",
						gestureToken: "new",
					}),
				],
				[
					{
						...target,
						updates: {
							params: { opacity: 0.9 },
							retime: { mode: "curve", points: [] },
						},
					},
				],
			);
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([
				expect.objectContaining({
					patch: expect.objectContaining({
						params: expect.objectContaining({ opacity: 0.9 }),
					}),
				}),
			]);
			gate.release();
			await pending;
			expect(f.commands).toHaveLength(1);
			expect(
				operations(f.commands[0]).map(({ payload }) => payload.keyframeId),
			).toEqual(["old-opacity"]);
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([
				expect.objectContaining({
					patch: expect.objectContaining({
						params: expect.objectContaining({ opacity: 0.9 }),
					}),
				}),
			]);
			const first = await f.session.snapshot();
			expect(first.revision.counter).toBe(before.revision.counter + 1);
			expect(f.editor.command.historyLength).toBe(1);
			await f.editor.timeline.commitPreview();
			expect(f.commands).toHaveLength(2);
			const ops = operations(f.commands[1]);
			expect(ops).toHaveLength(2);
			expect(ops.map(({ payload }) => payload.keyframeId).sort()).toEqual([
				"new-opacity",
				"new-retime",
			]);
			expect(
				ops.find(({ kind }) => kind === "timeline.edit-animation")?.payload,
			).toMatchObject({ capturedTime: 1090, value: 0.9 });
			expect(
				ops.find(({ kind }) => kind === "timeline.edit-retime")?.payload,
			).toMatchObject({ sourceTime: 9000, value: 2 });
			const after = await f.session.snapshot();
			const actual = element(scene(after));
			expect((actual.animations?.opacity as Json).keys).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ id: "old-opacity", time: 50, value: 0.1 }),
					expect.objectContaining({ id: "new-opacity", time: 90, value: 0.9 }),
				]),
			);
			expect(actual.retime?.points).toContainEqual(
				expect.objectContaining({
					id: "new-retime",
					sourceTime: 9000,
					rate: 2,
				}),
			);
			expect(after.revision.counter).toBe(before.revision.counter + 2);
			expect(f.editor.command.historyLength).toBe(2);
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
			await f.editor.command.undo();
			expectRestoredDocument(await f.session.snapshot(), first);
			await f.editor.command.undo();
			expectRestoredDocument(await f.session.snapshot(), before);
		} finally {
			gate.release();
			if (pending) await pending.catch(() => undefined);
			await f.dispose();
		}
	});

	test("same element ids on different tracks remain qualified in preview and native commands", async () => {
		const f = await openFixture();
		try {
			const before = await f.session.snapshot();
			preview(
				f,
				[
					animationIntent({
						action: "property-value",
						propertyPath: "opacity",
						capturedTime: 1040,
						value: 0.4,
						keyframeId: "main-id",
						gestureToken: "main",
					}),
					animationIntent({
						action: "property-value",
						trackId: "same-id-track",
						elementId: target.elementId,
						propertyPath: "opacity",
						capturedTime: 1050,
						value: 0.7,
						keyframeId: "overlay-id",
						gestureToken: "overlay",
					}),
				],
				[
					{ ...target, updates: { params: { opacity: 0.4 } } },
					{
						trackId: "same-id-track",
						elementId: target.elementId,
						updates: { params: { opacity: 0.7 } },
					},
				],
			);
			const patches = f.editor.timeline.getPreviewElementPatches();
			expect(patches).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						trackId: target.trackId,
						elementId: target.elementId,
						patch: expect.objectContaining({
							params: expect.objectContaining({ opacity: 0.4 }),
						}),
					}),
					expect.objectContaining({
						trackId: "same-id-track",
						elementId: target.elementId,
						patch: expect.objectContaining({
							params: expect.objectContaining({ opacity: 0.7 }),
						}),
					}),
				]),
			);
			const rendered = {
				...f.active(),
				tracks: JSON.parse(
					JSON.stringify(f.editor.timeline.getPreviewTracks()),
				),
			} as RawScene;
			expect(element(rendered).params.opacity).toBe(0.4);
			expect(element(rendered, "same-id-track").params.opacity).toBe(0.7);
			expect(await f.session.snapshot()).toEqual(before);
			await f.editor.timeline.commitPreview();
			const payloads = operations(f.commands[0]).map(({ payload }) => payload);
			expect(payloads).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						sourceTrackId: target.trackId,
						keyframeId: "main-id",
					}),
					expect.objectContaining({
						sourceTrackId: "same-id-track",
						keyframeId: "overlay-id",
					}),
				]),
			);
			const after = scene(await f.session.snapshot());
			expect((element(after).animations?.opacity as Json).keys).toContainEqual(
				expect.objectContaining({ id: "main-id", value: 0.4 }),
			);
			expect(
				(element(after, "same-id-track").animations?.opacity as Json).keys,
			).toContainEqual(
				expect.objectContaining({ id: "overlay-id", value: 0.7 }),
			);
			expect(
				(element(after).animations?.opacity as Json).keys,
			).not.toContainEqual(expect.objectContaining({ id: "overlay-id" }));
			expect(
				(element(after, "same-id-track").animations?.opacity as Json).keys,
			).not.toContainEqual(expect.objectContaining({ id: "main-id" }));
			expect(element(after).params).toEqual(element(scene(before)).params);
			expect(element(after, "same-id-track").params).toEqual(
				element(scene(before), "same-id-track").params,
			);
			expect(track(after, "graphic-track")).toEqual(
				track(scene(before), "graphic-track"),
			);
			expect(f.editor.command.historyLength).toBe(1);
		} finally {
			await f.dispose();
		}
	});

	test("scene switch and adapter replacement purge stale semantic overlays even when ids and gesture tokens match", async () => {
		const f = await openFixture();
		try {
			const before = await f.session.snapshot();
			preview(
				f,
				[
					animationIntent({
						action: "property-value",
						propertyPath: "opacity",
						capturedTime: 1010,
						value: 0.1,
						keyframeId: "stale",
						gestureToken: "same-token",
					}),
				],
				[{ ...target, updates: { params: { opacity: 0.1 } } }],
			);
			await f.editor.scenes.switchToScene({ sceneId: "main" });
			const switched = await f.session.snapshot();
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
			await f.editor.timeline.commitPreview();
			expect(await f.session.snapshot()).toEqual(switched);
			expect(f.commands).toHaveLength(0);
			preview(
				f,
				[
					animationIntent({
						action: "property-value",
						propertyPath: "opacity",
						capturedTime: 1020,
						value: 0.2,
						keyframeId: "new-scene",
						gestureToken: "same-token",
					}),
				],
				[{ ...target, updates: { params: { opacity: 0.2 } } }],
			);
			await f.editor.timeline.commitPreview();
			expect(onlyOperation(f).payload).toMatchObject({
				capturedTime: 1020,
				keyframeId: "new-scene",
			});
			const committed = await f.session.snapshot();
			expect(scene(committed, "linked")).toEqual(scene(before));
			expect(
				(element(scene(committed, "main")).animations?.opacity as Json).keys,
			).toContainEqual(
				expect.objectContaining({ id: "new-scene", time: 20, value: 0.2 }),
			);
			preview(
				f,
				[
					animationIntent({
						action: "property-value",
						propertyPath: "opacity",
						capturedTime: 1030,
						value: 0.3,
						keyframeId: "replaced",
						gestureToken: "same-token",
					}),
				],
				[{ ...target, updates: { params: { opacity: 0.3 } } }],
			);
			f.editor.scenes.attachHeadlessSession(null);
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
			f.editor.scenes.attachHeadlessSession(
				createHeadlessProjectAdapter(f.session),
			);
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([]);
			await f.editor.timeline.commitPreview();
			expect(await f.session.snapshot()).toEqual(committed);
			expect(f.commands).toHaveLength(1);
		} finally {
			await f.dispose();
		}
	});

	test("late invalid native batch clears only its own pending preview and preserves newer selection gesture revision history and redo", async () => {
		const f = await openFixture();
		let pending: Promise<void> | undefined;
		let gate: Deferred | undefined;
		try {
			await f.editor.timeline.editAnimationIntents({
				edits: [
					{
						kind: "animation",
						...target,
						action: "upsert",
						propertyPath: "opacity",
						time: 25,
						value: 0.2,
						keyframeId: "redo-seed",
					},
				],
			});
			await f.editor.command.undo();
			const before = await f.session.snapshot();
			preview(
				f,
				[
					animationIntent({
						action: "property-value",
						propertyPath: "opacity",
						capturedTime: 1030,
						value: 0.3,
						keyframeId: "valid-first",
						gestureToken: "bad",
					}),
					animationIntent({
						action: "property-value",
						propertyPath: "transform.positionX",
						capturedTime: 1030,
						value: "invalid-number",
						keyframeId: "invalid-last",
						gestureToken: "bad",
					}),
				],
				[{ ...target, updates: { params: { opacity: 0.3 } } }],
			);
			gate = f.pauseNext();
			pending = f.editor.timeline.commitPreview();
			const rejected = pending.then(
				() => {
					throw new Error("Invalid native batch unexpectedly applied");
				},
				(error: unknown) => error,
			);
			await Promise.race([
				gate.started,
				pending.then(() => {
					throw new Error("Invalid commit completed before executor gate");
				}),
			]);
			preview(
				f,
				[
					animationIntent({
						action: "property-value",
						propertyPath: "opacity",
						capturedTime: 1040,
						value: 0.4,
						keyframeId: "new",
						gestureToken: "new",
					}),
				],
				[{ ...target, updates: { params: { opacity: 0.4 } } }],
			);
			f.editor.selection.setSelectedElements({
				elements: [{ trackId: "same-id-track", elementId: target.elementId }],
			});
			const selected = f.editor.selection.getSnapshot();
			gate.release();
			expect(await rejected).toBeInstanceOf(Error);
			expect(f.outcomes.at(-1)).toMatchObject({ status: "rejected" });
			expect(operations(f.commands.at(-1)!)).toHaveLength(2);
			expect(await f.session.snapshot()).toEqual(before);
			expect(f.editor.command.historyLength).toBe(0);
			expect(f.editor.command.canRedo()).toBe(true);
			expect(f.editor.selection.getSnapshot()).toEqual(selected);
			expect(f.editor.timeline.getPreviewElementPatches()).toEqual([
				expect.objectContaining({
					patch: expect.objectContaining({
						params: expect.objectContaining({ opacity: 0.4 }),
					}),
				}),
			]);
		} finally {
			gate?.release();
			if (pending) await pending.catch(() => undefined);
			await f.dispose();
		}
	});

	test("explicit transform clear-path and residual params form one atomic batch while ordinary animated overlays never replace stale params", async () => {
		const f = await openFixture();
		try {
			const before = await f.session.snapshot();
			preview(
				f,
				[
					animationIntent({
						action: "clear-path",
						propertyPath: "transform.positionX",
						baseValue: 77,
						gestureToken: "transform-clear",
					}),
				],
				[
					{
						...target,
						updates: {
							params: { "transform.positionX": 77, "transform.positionY": 55 },
						},
					},
				],
			);
			await f.editor.timeline.commitPreview();
			const ops = operations(f.commands[0]);
			expect(ops).toHaveLength(2);
			expect(ops[0]).toMatchObject({
				kind: "timeline.edit-animation",
				payload: {
					action: "clear-path",
					propertyPath: "transform.positionX",
					baseValue: 77,
				},
			});
			expect(ops[1]).toMatchObject({
				kind: "timeline.set-params",
				payload: { params: { "transform.positionY": 55 } },
			});
			expect(ops[1].payload.params).not.toHaveProperty("opacity");
			const after = await f.session.snapshot();
			expect(element(scene(after)).params).toEqual({
				...element(scene(before)).params,
				"transform.positionX": 77,
				"transform.positionY": 55,
			});
			expect(
				element(scene(after)).animations?.["transform.positionX"],
			).toBeUndefined();
			expect(element(scene(after)).animations?.opacity).toEqual(
				element(scene(before)).animations?.opacity,
			);
			expect(after.revision.counter).toBe(before.revision.counter + 1);
			expect(f.editor.command.historyLength).toBe(1);
			await f.editor.command.undo();
			expectRestoredDocument(await f.session.snapshot(), before);
		} finally {
			await f.dispose();
		}
		const stale = await openFixture();
		try {
			const before = await stale.session.snapshot();
			const initialParams =
				stale.editor.scenes.getActiveScene().tracks.main.elements[0].params;
			preview(
				stale,
				[
					animationIntent({
						action: "property-value",
						propertyPath: "opacity",
						capturedTime: 1050,
						value: 0.4,
						keyframeId: "stale-opacity",
						gestureToken: "stale-overlay",
					}),
				],
				[
					{
						...target,
						updates: { params: { ...initialParams, opacity: 0.4 } },
					},
				],
			);
			const changed = await stale.session.executeEdit({
				kind: "timeline.set-params",
				commandId: "concurrent-params",
				expectedRevision: before.revision.counter,
				sceneId: "linked",
				payload: {
					payloadVersion: 1,
					...{ sourceTrackId: target.trackId, elementId: target.elementId },
					params: { volume: -12 },
					mode: "merge",
				},
			});
			expect(changed.status).toBe("applied");
			const live = await stale.session.snapshot();
			await stale.editor.timeline.commitPreview();
			const ops = operations(stale.commands.at(-1)!);
			expect(ops).toHaveLength(1);
			expect(ops[0].kind).toBe("timeline.edit-animation");
			const after = await stale.session.snapshot();
			expect(element(scene(after)).params).toEqual(element(scene(live)).params);
			expect(element(scene(after)).params.volume).toBe(-12);
			expect(
				(element(scene(after)).animations?.opacity as Json).keys,
			).toContainEqual(
				expect.objectContaining({ id: "stale-opacity", time: 50, value: 0.4 }),
			);
			expect(stale.editor.command.historyLength).toBe(1);
		} finally {
			await stale.dispose();
		}
	});

	test("registry-built descriptors support number select boolean and color targets through real animation preview commits", async () => {
		registerDynamicDefinitions();
		const f = await openFixture();
		try {
			const before = await f.session.snapshot();
			const dynamicEffect = { id: "dynamic-effect" };
			const source = f.editor.scenes.getActiveScene();
			const effectElement = source.tracks.main.elements[0];
			const graphicElement = source.tracks.overlay.find(
				({ id }) => id === "graphic-track",
			)?.elements[0];
			if (!graphicElement) throw new Error("missing dynamic graphic");
			expect(
				buildAnimationDescriptor({
					element: effectElement,
					propertyPath: `effects.${dynamicEffect.id}.params.number`,
				})?.codec,
			).toBe("scalar-number-v1");
			expect(
				buildAnimationDescriptor({
					element: effectElement,
					propertyPath: `effects.${dynamicEffect.id}.params.choice`,
				})?.codec,
			).toBe("discrete-string-v1");
			expect(
				buildAnimationDescriptor({
					element: effectElement,
					propertyPath: `effects.${dynamicEffect.id}.params.toggle`,
				})?.codec,
			).toBe("discrete-boolean-v1");
			expect(
				buildAnimationDescriptor({
					element: graphicElement,
					propertyPath: "params.tint",
				})?.codec,
			).toBe("linear-rgba-v1");
			preview(f, [
				animationIntent({
					action: "upsert",
					propertyPath: `effects.${dynamicEffect.id}.params.number`,
					time: 10,
					value: 2,
					keyframeId: "number",
					gestureToken: "registry",
				}),
				animationIntent({
					action: "upsert",
					propertyPath: `effects.${dynamicEffect.id}.params.choice`,
					time: 10,
					value: "warm",
					keyframeId: "choice",
					gestureToken: "registry",
				}),
				animationIntent({
					action: "upsert",
					propertyPath: `effects.${dynamicEffect.id}.params.toggle`,
					time: 10,
					value: true,
					keyframeId: "toggle",
					gestureToken: "registry",
				}),
				animationIntent({
					action: "upsert",
					trackId: "graphic-track",
					elementId: "dynamic-graphic",
					propertyPath: "params.tint",
					time: 10,
					value: "#abcdef",
					keyframeId: "tint",
					gestureToken: "registry",
				}),
			]);
			await f.editor.timeline.commitPreview();
			const payloads = operations(f.commands[0]).map(({ payload }) => payload);
			expect(
				payloads.map(({ descriptor }) => (descriptor as Json).codec).sort(),
			).toEqual([
				"discrete-boolean-v1",
				"discrete-string-v1",
				"linear-rgba-v1",
				"scalar-number-v1",
			]);
			for (const payload of payloads) {
				expect(payload).not.toHaveProperty("animations");
				expect(payload).not.toHaveProperty("retime");
			}
			const after = await f.session.snapshot();
			expect(element(scene(after)).params).toEqual(
				element(scene(before)).params,
			);
			expect(element(scene(after)).effects).toEqual(
				element(scene(before)).effects,
			);
			expect(
				element(scene(after), "graphic-track", "dynamic-graphic").params,
			).toEqual(
				element(scene(before), "graphic-track", "dynamic-graphic").params,
			);
			expect(
				(
					element(scene(after)).animations?.[
						"effects.dynamic-effect.params.choice"
					] as Json
				).keys,
			).toContainEqual(
				expect.objectContaining({ id: "choice", value: "warm" }),
			);
			expect(
				(
					element(scene(after)).animations?.[
						"effects.dynamic-effect.params.toggle"
					] as Json
				).keys,
			).toContainEqual(expect.objectContaining({ id: "toggle", value: true }));
			expect(
				(
					element(scene(after)).animations?.[
						"effects.dynamic-effect.params.number"
					] as Json
				).keys,
			).toContainEqual(expect.objectContaining({ id: "number", value: 2 }));
			expect(
				Object.keys(
					element(scene(after), "graphic-track", "dynamic-graphic")
						.animations?.["params.tint"] ?? {},
				).sort(),
			).toEqual(["a", "b", "g", "r"]);
			expect(f.editor.command.historyLength).toBe(1);
			await f.editor.command.undo();
			expectRestoredDocument(await f.session.snapshot(), before);
		} finally {
			await f.dispose();
		}
	});

	test("retime preview is semantic: cancel preserves source duration and one committed set-constant revision is undoable", async () => {
		const f = await openFixture({
			document: documentFixture((value) => {
				const source = element(value);
				source.duration = 120000;
				source.sourceDuration = 120000;
			}),
		});
		try {
			const before = await f.session.snapshot();
			const original = element(scene(before));
			preview(
				f,
				[
					retimeIntent({
						action: "set-constant",
						rate: 2,
						maintainPitch: true,
						gestureToken: "retime-cancel",
					}),
				],
				[
					{
						...target,
						updates: {
							duration: time(60000),
							retime: { mode: "constant", rate: 2, maintainPitch: true },
						},
					},
				],
			);
			expect(
				f.editor.timeline.getPreviewElementPatches()[0]?.patch.duration,
			).toBe(time(60000));
			expect(await f.session.snapshot()).toEqual(before);
			f.editor.timeline.discardPreview();
			expect(await f.session.snapshot()).toEqual(before);
			preview(
				f,
				[
					retimeIntent({
						action: "set-constant",
						rate: 2,
						maintainPitch: false,
						gestureToken: "retime-commit",
					}),
				],
				[
					{
						...target,
						updates: {
							duration: time(60000),
							retime: { mode: "constant", rate: 2, maintainPitch: false },
						},
					},
				],
			);
			await f.editor.timeline.commitPreview();
			const op = onlyOperation(f);
			expect(op).toMatchObject({
				kind: "timeline.edit-retime",
				payload: { action: "set-constant", rate: 2, maintainPitch: false },
			});
			expect(op.payload).not.toHaveProperty("retime");
			expect(f.editor.command.historyLength).toBe(1);
			const after = await f.session.snapshot();
			expect(element(scene(after)).duration).toBe(60000);
			expect(after.revision.counter).toBe(before.revision.counter + 1);
			await f.editor.command.undo();
			expectRestoredDocument(await f.session.snapshot(), before);
			expect(element(scene(await f.session.snapshot()))).toEqual(original);
		} finally {
			await f.dispose();
		}
	});

	test("unqualified animated and retime preview paths remain rejected", async () => {
		const f = await openFixture();
		try {
			f.editor.timeline.previewElements({
				updates: [{ ...target, updates: { animations: {} } }],
			});
			await expect(f.editor.timeline.commitPreview()).rejects.toThrow(
				"semantic intents",
			);
			f.editor.timeline.discardPreview();
			f.editor.timeline.previewElements({
				updates: [
					{ ...target, updates: { retime: { mode: "constant", rate: 2 } } },
				],
			});
			await expect(f.editor.timeline.commitPreview()).rejects.toThrow(
				"semantic intents",
			);
		} finally {
			await f.dispose();
		}
	});
	test("native key removal records pruned key selection with exact undo and redo restoration", async () => {
		const f = await openFixture();
		try {
			const keyframe = {
				...target,
				propertyPath: "opacity",
				keyframeId: "left",
			};
			f.editor.selection.setSelectedKeyframes({ keyframes: [keyframe] });
			const before = await f.session.snapshot();
			await f.editor.timeline.removeKeyframes({ keyframes: [keyframe] });
			expect(f.editor.selection.getSelectedKeyframes()).toEqual([]);
			const after = await f.session.snapshot();
			await f.editor.command.undo();
			expect(f.editor.selection.getSelectedKeyframes()).toEqual([keyframe]);
			expectRestoredDocument(await f.session.snapshot(), before);
			await f.editor.command.redo();
			expect(f.editor.selection.getSelectedKeyframes()).toEqual([]);
			expectRestoredDocument(await f.session.snapshot(), after);
		} finally {
			await f.dispose();
		}
	});
	test("native speed key creation restores intended point selection through undo and redo", async () => {
		const f = await openFixture();
		try {
			const keyframe = {
				...target,
				propertyPath: "retime.speed",
				keyframeId: "selected-speed",
			};
			const before = await f.session.snapshot();
			await f.editor.timeline.editAnimationIntents({
				edits: [
					{
						kind: "retime",
						...target,
						action: "upsert-point",
						time: 50,
						sourceTime: 50,
						value: 2,
						keyframeId: keyframe.keyframeId,
					},
				],
				selectKeyframes: [keyframe],
			});
			expect(f.editor.selection.getSelectedKeyframes()).toEqual([keyframe]);
			const after = await f.session.snapshot();
			await f.editor.command.undo();
			expect(f.editor.selection.getSelectedKeyframes()).toEqual([]);
			expectRestoredDocument(await f.session.snapshot(), before);
			await f.editor.command.redo();
			expect(f.editor.selection.getSelectedKeyframes()).toEqual([keyframe]);
			expectRestoredDocument(await f.session.snapshot(), after);
		} finally {
			await f.dispose();
		}
	});
	test("replacement adapters capture fresh parameter baselines when gesture identities are reused", async () => {
		const f = await openFixture();
		try {
			const originalParams =
				f.editor.scenes.getActiveScene().tracks.main.elements[0].params;
			preview(
				f,
				[
					animationIntent({
						action: "property-value",
						propertyPath: "opacity",
						capturedTime: 1050,
						value: 0.2,
						keyframeId: "old",
						gestureToken: "reused",
					}),
				],
				[
					{
						...target,
						updates: { params: { ...originalParams, opacity: 0.2 } },
					},
				],
			);
			let revision = (await f.session.snapshot()).revision.counter;
			await f.session.executeEdit({
				kind: "timeline.set-params",
				commandId: "baseline-before-replacement",
				expectedRevision: revision,
				sceneId: "linked",
				payload: {
					payloadVersion: 1,
					sourceTrackId: target.trackId,
					elementId: target.elementId,
					mode: "merge",
					params: { volume: -12 },
				},
			});
			f.editor.scenes.attachHeadlessSession(null);
			f.editor.scenes.attachHeadlessSession(
				createHeadlessProjectAdapter(f.session),
			);
			const freshParams =
				f.editor.scenes.getActiveScene().tracks.main.elements[0].params;
			preview(
				f,
				[
					animationIntent({
						action: "property-value",
						propertyPath: "opacity",
						capturedTime: 1050,
						value: 0.4,
						keyframeId: "fresh",
						gestureToken: "reused",
					}),
				],
				[
					{
						...target,
						updates: {
							params: {
								...freshParams,
								opacity: 0.4,
								"transform.positionY": 55,
							},
						},
					},
				],
			);
			revision = (await f.session.snapshot()).revision.counter;
			await f.session.executeEdit({
				kind: "timeline.set-params",
				commandId: "baseline-after-replacement",
				expectedRevision: revision,
				sceneId: "linked",
				payload: {
					payloadVersion: 1,
					sourceTrackId: target.trackId,
					elementId: target.elementId,
					mode: "merge",
					params: { volume: -20 },
				},
			});
			await f.editor.timeline.commitPreview();
			const actual = element(scene(await f.session.snapshot()));
			expect(actual.params.volume).toBe(-20);
			expect(actual.params["transform.positionY"]).toBe(55);
			expect((actual.animations?.opacity as Json).keys).toContainEqual(
				expect.objectContaining({ id: "fresh", value: 0.4 }),
			);
		} finally {
			await f.dispose();
		}
	});
	test("speed gesture undo restores selection from before preview selected its new point", async () => {
		const f = await openFixture();
		try {
			const previous = {
				...target,
				propertyPath: "opacity",
				keyframeId: "right",
			};
			const created = {
				...target,
				propertyPath: "retime.speed",
				keyframeId: "gesture-speed",
			};
			f.editor.selection.setSelectedKeyframes({ keyframes: [previous] });
			preview(
				f,
				[
					retimeIntent({
						action: "upsert-point",
						time: 50,
						sourceTime: 50,
						value: 2,
						keyframeId: created.keyframeId,
						gestureToken: "speed-selected-preview",
					}),
				],
				[
					{
						...target,
						updates: {
							retime: {
								mode: "curve",
								points: [
									{
										id: created.keyframeId,
										sourceTime: time(50),
										rate: 2,
										segmentToNext: "linear",
										tangentMode: "flat",
									},
								],
							},
						},
					},
				],
			);
			f.editor.selection.setSelectedKeyframes({ keyframes: [created] });
			await f.editor.timeline.commitPreview();
			expect(f.editor.selection.getSelectedKeyframes()).toEqual([created]);
			await f.editor.command.undo();
			expect(f.editor.selection.getSelectedKeyframes()).toEqual([previous]);
			await f.editor.command.redo();
			expect(f.editor.selection.getSelectedKeyframes()).toEqual([created]);
		} finally {
			await f.dispose();
		}
	});
});
