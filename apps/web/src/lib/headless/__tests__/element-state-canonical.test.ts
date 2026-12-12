import { expect, test } from "bun:test";
import { executeTimelineEditJson } from "rimecut-wasm";
import {
	createInMemoryEngine,
	type EditOutcome,
	type ProjectDocument,
	type TimelineEditCommand,
} from "@rimecut/api/headless/host";
import type { EditorCore } from "@/core";
import { CommandManager } from "@/core/managers/commands";
import { createHeadlessProjectAdapter } from "@/core/managers/headless-project-adapter";
import { ScenesManager } from "@/core/managers/scenes-manager";
import { SelectionManager } from "@/core/managers/selection-manager";
import { TimelineManager } from "@/core/managers/timeline-manager";
import type { TScene } from "@/lib/timeline";
import seed from "../../../../../../packages/api/__tests__/fixtures/timeline-edit-conformance.golden.json";
import golden from "../../../../../../packages/api/__tests__/fixtures/timeline-scene.golden.json";

type Json = Record<string, unknown>;
type Track = Json & { id: string; elements: Json[] };
type Scene = Json & {
	id: string;
	tracks: { main: Track; overlay: Track[]; audio: Track[] };
};
function scene(document: ProjectDocument, id = "linked"): Scene {
	const payload = document.scenes.find((ref) => ref.sceneId === id)
		?.payload as Json;
	if (!payload) throw new Error(`Missing scene ${id}`);
	return (payload.scenePayload ?? payload) as Scene;
}
const sourceVideo = {
	id: "source-video",
	type: "video",
	name: "Source",
	mediaId: "source-media",
	startTime: 120000,
	duration: 240000,
	trimStart: 60000,
	trimEnd: 180000,
	sourceDuration: 720000,
	retime: { rate: 2, maintainPitch: false, opaque: "retime" },
	params: { opacity: 0.6, muted: true },
	hidden: false,
	isSourceAudioEnabled: true,
	animations: {
		volume: {
			keys: [
				{
					id: "source-key-a",
					time: 0,
					value: -12,
					segmentToNext: "linear",
					tangentMode: "auto",
					opaque: { keep: true },
				},
				{
					id: "source-key-b",
					time: 240000,
					value: -3,
					segmentToNext: "linear",
					tangentMode: "auto",
				},
			],
			extrapolation: { before: "hold", after: "linear" },
		},
		opacity: {
			keys: [
				{
					id: "opacity-key",
					time: 0,
					value: 0.6,
					segmentToNext: "linear",
					tangentMode: "auto",
				},
			],
		},
	},
	effects: [
		{
			id: "video-fx",
			type: "bloom",
			enabled: true,
			params: { intensity: 0.3 },
		},
	],
	masks: [],
	elementOpaque: { keep: true },
};
const eligibleTypes = ["video", "image", "text", "sticker", "gauge", "graphic"];
const ref = (elementId: string) => ({
	trackId:
		(
			{
				text: "text-track",
				sticker: "graphic-track",
				graphic: "graphic-track",
				gauge: "graphic-track",
				"unsupported-effect": "effect-track",
				"unsupported-audio": "audio-track",
			} as Record<string, string>
		)[elementId] ?? "source-main",
	elementId,
});
function fixtureDocument(): ProjectDocument {
	const base = structuredClone(seed.seed) as unknown as ProjectDocument;
	const initial = structuredClone(golden.scene);
	const linked = {
		...initial,
		id: "linked",
		name: "Linked",
		isMain: false,
		order: 1,
		tracks: {
			main: {
				id: "source-main",
				type: "video",
				name: "Main",
				hidden: false,
				muted: false,
				elements: [
					structuredClone(sourceVideo),
					{
						...structuredClone(initial.tracks.main.elements[2]),
						id: "image",
						hidden: true,
					},
					{
						...structuredClone(initial.tracks.main.elements[3]),
						id: "unsupported-template-clip",
						templateMeta: { name: "Inner", thumbnail: "", editableTexts: [] },
					},
				],
			},
			overlay: [
				{
					id: "text-track",
					type: "text",
					name: "Text",
					hidden: false,
					elements: [
						{
							...structuredClone(initial.tracks.overlay[0].elements[0]),
							id: "text",
							hidden: true,
						},
					],
				},
				{
					id: "graphic-track",
					type: "graphic",
					name: "Graphics",
					hidden: false,
					elements: [
						{
							...structuredClone(initial.tracks.overlay[1].elements[0]),
							id: "graphic",
							hidden: true,
						},
						{
							id: "sticker",
							type: "sticker",
							name: "Sticker",
							stickerId: "sticker-test",
							startTime: 0,
							duration: 240000,
							trimStart: 0,
							trimEnd: 0,
							params: {},
							hidden: true,
						},
						{
							id: "gauge",
							type: "gauge",
							name: "Gauge",
							gaugeId: "gauge-speed",
							bindings: { value: "speed" },
							unitSystem: "metric",
							startTime: 0,
							duration: 240000,
							trimStart: 0,
							trimEnd: 0,
							params: {},
							hidden: true,
						},
					],
				},
				{
					id: "effect-track",
					type: "effect",
					name: "Effects",
					hidden: false,
					elements: [
						{
							...structuredClone(initial.tracks.overlay[2].elements[0]),
							id: "unsupported-effect",
						},
					],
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
							...structuredClone(initial.tracks.audio[0].elements[0]),
							id: "unsupported-audio",
							startTime: 9600000,
						},
					],
				},
			],
		},
	} as unknown as Scene;
	const main: Scene = {
		...structuredClone(linked),
		id: "main",
		name: "Main",
		isMain: true,
		order: 0,
		tracks: {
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
						params: {},
						templateId: "linked",
						templateScene: structuredClone(linked),
						templateMeta: { name: "Linked", thumbnail: "", editableTexts: [] },
					},
				],
			},
			overlay: [],
			audio: [],
		},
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
				scenePayload: value,
			},
		})),
	};
}
async function openFixture(assets = true, hasAudio = true) {
	const document = fixtureDocument();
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
		},
		save: { markDirty: () => undefined },
		media: {
			getAssets: () =>
				assets
					? [{ id: "source-media", type: "video", name: "Source", hasAudio }]
					: [],
		},
	});
	Object.assign(editor, {
		scenes: new ScenesManager(editor),
		selection: new SelectionManager(editor),
		command: new CommandManager(editor),
		timeline: new TimelineManager(editor),
	});
	editor.scenes.initializeScenes({
		scenes: document.scenes.map(
			(value) =>
				structuredClone(scene(document, value.sceneId)) as unknown as TScene,
		),
		currentSceneId: "linked",
	});
	editor.scenes.attachHeadlessSession(adapter);
	editor.selection.setSelectedElements({
		elements: [ref("source-video"), ref("gauge")],
	});
	return {
		editor,
		session,
		adapter,
		commands,
		outcomes,
		active: () =>
			JSON.parse(JSON.stringify(editor.scenes.getActiveScene())) as Scene,
		dispose: async () => {
			editor.scenes.attachHeadlessSession(null);
			await session.dispose();
		},
	};
}
function audio(value: Scene): Json[] {
	return value.tracks.audio
		.flatMap((track) => track.elements)
		.filter((element) => element.id !== "unsupported-audio");
}
function source(value: Scene): Json {
	return value.tracks.main.elements[0];
}
function expectedAudio(id: unknown, keyIds: readonly string[]): Json {
	return {
		id,
		type: "audio",
		sourceType: "upload",
		mediaId: "source-media",
		name: "Source",
		startTime: 120000,
		duration: 240000,
		trimStart: 60000,
		trimEnd: 180000,
		sourceDuration: 720000,
		retime: { rate: 2, maintainPitch: false, opaque: "retime" },
		params: { volume: 0, muted: true },
		animations: {
			volume: {
				keys: [
					{
						id: keyIds[0],
						time: 0,
						value: -12,
						segmentToNext: "linear",
						tangentMode: "auto",
						opaque: { keep: true },
					},
					{
						id: keyIds[1],
						time: 240000,
						value: -3,
						segmentToNext: "linear",
						tangentMode: "auto",
					},
				],
				extrapolation: { before: "hold", after: "linear" },
			},
		},
	};
}

test("WASM visibility uses actual visual capabilities and group state, preserving selection and linked scene history", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		const selected = f.editor.selection.getSnapshot();
		const elements = [
			...eligibleTypes.map((type) =>
				ref(type === "video" ? "source-video" : type),
			),
			...["template-clip", "effect", "audio"].map((type) =>
				ref(`unsupported-${type}`),
			),
			ref("missing"),
		];
		await f.editor.timeline.toggleElementsVisibility({ elements });
		const after = await f.session.snapshot();
		expect(f.editor.command.historyLength).toBe(1);
		expect(f.outcomes.at(-1)?.status).toBe("applied");
		expect(f.active()).toEqual(scene(after));
		expect(
			[f.active().tracks.main, ...f.active().tracks.overlay]
				.flatMap((track) => track.elements)
				.filter((element) => eligibleTypes.includes(element.type as string))
				.map((element) => element.hidden),
		).toEqual([true, true, true, true, true, true]);
		expect(f.active().tracks.main.elements[2]).toEqual(
			scene(before).tracks.main.elements[2],
		);
		expect(f.active().tracks.overlay[2]).toEqual(
			scene(before).tracks.overlay[2],
		);
		expect(f.active().tracks.audio).toEqual(scene(before).tracks.audio);
		expect(f.editor.selection.getSnapshot()).toEqual(selected);
		expect(scene(after, "main").tracks.main.elements[0].templateScene).toEqual(
			scene(after),
		);
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		await f.editor.command.redo();
		expect((await f.session.snapshot()).scenes).toEqual(after.scenes);
		await f.editor.timeline.toggleElementsVisibility({ elements });
		expect(
			[f.active().tracks.main, ...f.active().tracks.overlay]
				.flatMap((track) => track.elements)
				.filter((element) => eligibleTypes.includes(element.type as string))
				.map((element) => element.hidden),
		).toEqual([false, false, false, false, false, false]);
	} finally {
		await f.dispose();
	}
});

test("two queued visibility toggles cancel; missing and unsupported refs are no-ops", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		await Promise.all([
			f.editor.timeline.toggleElementsVisibility({
				elements: [ref("source-video")],
			}),
			f.editor.timeline.toggleElementsVisibility({
				elements: [ref("source-video")],
			}),
		]);
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		expect(f.editor.command.historyLength).toBe(2);
		const unchanged = await f.session.snapshot();
		await f.editor.timeline.toggleElementsVisibility({
			elements: [
				ref("missing"),
				ref("unsupported-audio"),
				ref("unsupported-effect"),
				ref("unsupported-template-clip"),
			],
		});
		expect(await f.session.snapshot()).toEqual(unchanged);
		expect(f.editor.command.historyLength).toBe(2);
	} finally {
		await f.dispose();
	}
});

test("WASM source-audio extraction projects full audio independently, undo/redo keeps new keys stable, recovery leaves audio and re-extraction adds another", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		const selection = f.editor.selection.getSnapshot();
		await f.editor.timeline.toggleSourceAudioSeparation(ref("source-video"));
		const extracted = await f.session.snapshot();
		const detached = audio(scene(extracted))[0];
		expect(scene(extracted).tracks.audio).toHaveLength(1);
		expect(scene(extracted).tracks.audio[0].id).toBe("audio-track");
		const keys = (
			((detached.animations as Json).volume as Json).keys as Json[]
		).map((key) => key.id as string);
		expect(keys).toHaveLength(2);
		expect(new Set(keys).size).toBe(2);
		expect(
			keys.every(
				(key) => !["source-key-a", "source-key-b", "opacity-key"].includes(key),
			),
		).toBe(true);
		const wire = f.commands.find(
			(command) => command.kind === "timeline.toggle-source-audio",
		);
		expect(wire).toBeDefined();
		const audioElementId = (wire?.payload as unknown as Json)
			.audioElementId as string;
		expect(keys).toEqual([
			`${audioElementId}:volume:0`,
			`${audioElementId}:volume:1`,
		]);
		expect(detached).toEqual(expectedAudio(audioElementId, keys));
		expect(source(scene(extracted))).toEqual({
			...sourceVideo,
			isSourceAudioEnabled: false,
		});
		expect(f.active()).toEqual(scene(extracted));
		expect(f.outcomes.at(-1)?.status).toBe("applied");
		expect(f.editor.selection.getSnapshot()).toEqual(selection);
		expect(f.editor.command.historyLength).toBe(1);
		expect(
			scene(extracted, "main").tracks.main.elements[0].templateScene,
		).toEqual(scene(extracted));
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		await f.editor.command.redo();
		expect((await f.session.snapshot()).scenes).toEqual(extracted.scenes);
		expect(audio(f.active())[0]).toEqual(detached);
		await f.editor.timeline.toggleSourceAudioSeparation(ref("source-video"));
		expect(source(f.active()).isSourceAudioEnabled).toBe(true);
		expect(audio(f.active())).toEqual([detached]);
		await f.editor.timeline.toggleSourceAudioSeparation(ref("source-video"));
		expect(audio(f.active())).toHaveLength(2);
		expect(f.active().tracks.audio).toHaveLength(2);
		expect(f.active().tracks.audio[0].id).not.toBe("audio-track");
		expect(f.active().tracks.audio[1].id).toBe("audio-track");
		expect(audio(f.active())[0].id).not.toBe(detached.id);
		expect(
			audio(f.active()).find((element) => element.id === detached.id),
		).toEqual(detached);
	} finally {
		await f.dispose();
	}
});

test("source-audio missing asset and unsupported or missing UI refs do not create history", async () => {
	const f = await openFixture(false);
	try {
		const before = await f.session.snapshot();
		for (const elementId of [
			"source-video",
			"missing",
			"gauge",
			"unsupported-audio",
		]) {
			await f.editor.timeline.toggleSourceAudioSeparation(ref(elementId));
		}
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.editor.command.historyLength).toBe(0);
	} finally {
		await f.dispose();
	}
});

test("late missing batch targets and duplicate audio identities fail atomically in WASM", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		const batch = await f.session.executeEdit({
			kind: "timeline.batch",
			commandId: "state-late-missing",
			sceneId: "linked",
			expectedRevision: before.revision.counter,
			payload: {
				payloadVersion: 1,
				operations: [
					{
						kind: "timeline.set-element-state",
						payload: {
							payloadVersion: 1,
							elementId: "source-video",
							sourceTrackId: "source-main",
							hidden: true,
						},
					},
					{
						kind: "timeline.set-element-state",
						payload: {
							payloadVersion: 1,
							elementId: "missing",
							sourceTrackId: "source-main",
							hidden: true,
						},
					},
				],
			},
		} as TimelineEditCommand);
		expect(batch.status).toBe("failed");
		expect(await f.session.snapshot()).toEqual(before);
		const duplicate = await f.session.executeEdit({
			kind: "timeline.toggle-source-audio",
			commandId: "duplicate-audio-id",
			sceneId: "linked",
			expectedRevision: before.revision.counter,
			payload: {
				payloadVersion: 1,
				elementId: "source-video",
				sourceTrackId: "source-main",
				audioElementId: "gauge",
				newTrackId: "new-audio-track",
				mediaAvailable: true,
				mediaHasAudio: true,
			},
		} as TimelineEditCommand);
		expect(duplicate.status).toBe("failed");
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.editor.command.historyLength).toBe(0);
	} finally {
		await f.dispose();
	}
});

test("queued element-state UI edits remain bound to their originating adapter", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		const pending = f.editor.timeline.toggleElementsVisibility({
			elements: [ref("source-video")],
		});
		const rejected = pending.then(
			() => false,
			() => true,
		);
		f.editor.scenes.attachHeadlessSession(null);
		expect(await rejected).toBe(true);
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.editor.command.historyLength).toBe(0);
	} finally {
		await f.dispose();
	}
});

test("two queued source-audio toggles recover the source and retain exactly one detached audio", async () => {
	const f = await openFixture();
	try {
		const selection = f.editor.selection.getSnapshot();
		await Promise.all([
			f.editor.timeline.toggleSourceAudioSeparation(ref("source-video")),
			f.editor.timeline.toggleSourceAudioSeparation(ref("source-video")),
		]);
		expect(source(f.active()).isSourceAudioEnabled).toBe(true);
		expect(audio(f.active())).toHaveLength(1);
		expect(f.editor.command.historyLength).toBe(2);
		expect(f.editor.selection.getSnapshot()).toEqual(selection);
		expect(f.active()).toEqual(scene(await f.session.snapshot()));
	} finally {
		await f.dispose();
	}
});

test("provided wire audio identities yield deterministic audio and key identities across independent WASM sessions", async () => {
	const first = await openFixture();
	const second = await openFixture();
	try {
		for (const f of [first, second]) {
			const before = await f.session.snapshot();
			const result = await f.session.executeEdit({
				kind: "timeline.toggle-source-audio",
				commandId: "fixed-extraction",
				sceneId: "linked",
				expectedRevision: before.revision.counter,
				payload: {
					payloadVersion: 1,
					elementId: "source-video",
					sourceTrackId: "source-main",
					audioElementId: "fixed-detached-audio",
					newTrackId: "fixed-detached-track",
					mediaAvailable: true,
					mediaHasAudio: true,
				},
			} as TimelineEditCommand);
			expect(result.status).toBe("applied");
		}
		const firstAudio = audio(scene(await first.session.snapshot()))[0];
		const secondAudio = audio(scene(await second.session.snapshot()))[0];
		expect(firstAudio.id).toBe("fixed-detached-audio");
		expect(firstAudio).toEqual(secondAudio);
		const keys = (
			((firstAudio.animations as Json).volume as Json).keys as Json[]
		).map((key) => key.id as string);
		expect(keys).toEqual([
			"fixed-detached-audio:volume:0",
			"fixed-detached-audio:volume:1",
		]);
		expect(firstAudio).toEqual(
			expectedAudio("fixed-detached-audio", [
				"fixed-detached-audio:volume:0",
				"fixed-detached-audio:volume:1",
			]),
		);
	} finally {
		await first.dispose();
		await second.dispose();
	}
});

test("explicitly silent source assets are capability no-ops", async () => {
	const f = await openFixture(true, false);
	try {
		const before = await f.session.snapshot();
		await f.editor.timeline.toggleSourceAudioSeparation(ref("source-video"));
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.editor.command.historyLength).toBe(0);
	} finally {
		await f.dispose();
	}
});

test("queued source-audio edits retain their original adapter binding", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		const pending = f.editor.timeline.toggleSourceAudioSeparation(
			ref("source-video"),
		);
		const rejected = pending.then(
			() => false,
			() => true,
		);
		f.editor.scenes.attachHeadlessSession(null);
		expect(await rejected).toBe(true);
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.editor.command.historyLength).toBe(0);
	} finally {
		await f.dispose();
	}
});

test("queued element mute toggles cancel without replacing unrelated parameters", async () => {
	const f = await openFixture();
	try {
		const before = await f.session.snapshot();
		const elements = [ref("source-video"), ref("gauge")];
		await Promise.all([
			f.editor.timeline.toggleElementsMuted({ elements }),
			f.editor.timeline.toggleElementsMuted({ elements }),
		]);
		expect((await f.session.snapshot()).revision.counter).toBe(
			before.revision.counter + 2,
		);
		expect(source(f.active()).params).toEqual(sourceVideo.params);
		expect(f.active().tracks.audio).toEqual(scene(before).tracks.audio);
		expect(f.editor.command.historyLength).toBe(2);
		await f.editor.command.undo();
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
	} finally {
		await f.dispose();
	}
});

test("source recovery is not skipped behind an earlier queued state edit when media is missing", async () => {
	const f = await openFixture(false);
	try {
		const before = await f.session.snapshot();
		const disable = f.adapter.executeTimelineEdit({
			kind: "timeline.set-element-state",
			commandId: "queued-disable",
			expectedRevision: before.revision.counter,
			sceneId: "linked",
			payload: {
				payloadVersion: 1,
				elementId: "source-video",
				sourceTrackId: "source-main",
				isSourceAudioEnabled: false,
			},
		});
		const recover = f.editor.timeline.toggleSourceAudioSeparation(
			ref("source-video"),
		);
		expect((await disable).status).toBe("applied");
		await recover;
		expect(source(f.active()).isSourceAudioEnabled).toBe(true);
		expect((await f.session.snapshot()).revision.counter).toBe(
			before.revision.counter + 2,
		);
		expect(audio(f.active())).toEqual([]);
		expect(f.editor.command.historyLength).toBe(1);
	} finally {
		await f.dispose();
	}
});

test("state-only edits do not undo unrelated selection changes made while dispatch is pending", async () => {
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
		const pending = f.editor.timeline.toggleElementsVisibility({
			elements: [ref("source-video")],
		});
		await started;
		f.editor.selection.setSelectedElements({ elements: [ref("gauge")] });
		const selection = f.editor.selection.getSnapshot();
		release();
		await pending;
		await f.editor.command.undo();
		expect(f.editor.selection.getSnapshot()).toEqual(selection);
		await f.editor.command.redo();
		expect(f.editor.selection.getSnapshot()).toEqual(selection);
	} finally {
		release();
		await f.dispose();
	}
});

test("group toggles inspect every same-ID element in the guarded track", async () => {
	const f = await openFixture();
	try {
		const updated = f.active();
		const duplicate = structuredClone(updated.tracks.main.elements[0]);
		updated.tracks.main.elements[0].hidden = true;
		duplicate.hidden = false;
		duplicate.params = { ...(duplicate.params as Json), muted: false };
		updated.tracks.main.elements.push(duplicate);
		await f.adapter.upsertScene(updated as unknown as TScene);
		await f.editor.timeline.toggleElementsVisibility({
			elements: [ref("source-video")],
		});
		expect(
			f
				.active()
				.tracks.main.elements.filter((element) => element.id === "source-video")
				.map((element) => element.hidden),
		).toEqual([true, true]);
		await f.editor.timeline.toggleElementsMuted({
			elements: [ref("source-video")],
		});
		expect(
			f
				.active()
				.tracks.main.elements.filter((element) => element.id === "source-video")
				.map((element) => element.params),
		).toEqual([
			{ opacity: 0.6, muted: true },
			{ opacity: 0.6, muted: true },
		]);
	} finally {
		await f.dispose();
	}
});
