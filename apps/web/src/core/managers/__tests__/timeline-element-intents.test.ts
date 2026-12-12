import { afterEach, expect, spyOn, test } from "bun:test";
import type { EditorCore } from "@/core";
import type { TProject } from "@/lib/project/types";
import type { MediaAsset } from "@/lib/media/types";
import type {
	SceneTracks,
	TScene,
	VideoElement,
	TextElement,
	TemplateClipElement,
} from "@/lib/timeline";
import { markSourceValidated } from "@/lib/media/media-admission";
import { storageService } from "@/services/storage/service";
import type {
	ProjectDocument,
	ProjectMediaRef,
	ProjectTransactionOutcome,
} from "@rimecut/api/headless";
import { createInMemoryEngine } from "@rimecut/api/headless/host";
import {
	executeProjectTransactionJson,
	reapplyProjectDocumentDeltaJson,
	executeTimelineEditJson,
} from "rimecut-wasm";
import type { MediaTime } from "@/lib/wasm";
import { ScenesManager } from "../scenes-manager";
import { SelectionManager } from "../selection-manager";
import { CommandManager } from "../commands";
import { MediaManager } from "../media-manager";
import { TimelineManager } from "../timeline-manager";
import { createHeadlessProjectAdapter } from "../headless-project-adapter";

const HASH = "0".repeat(64);
const TICKS_PER_SECOND = 120_000;
const t = (value: number): MediaTime => value as MediaTime;

function sourceAsset(
	id: string,
	duration: number,
	type: "video" | "image" = "video",
): MediaAsset {
	const source = {
		kind: "file" as const,
		file: new File([`${id}-bytes`], `${id}.mp4`, { type: "video/mp4" }),
	};
	markSourceValidated(source);
	return {
		id,
		name: `${id}.mp4`,
		type,
		size: source.file.size,
		lastModified: 0,
		duration,
		width: 1920,
		height: 1080,
		hasAudio: type === "video",
		source,
		url: `blob:${id}`,
	};
}

function mediaRef(asset: MediaAsset): ProjectMediaRef {
	return {
		mediaId: asset.id,
		descriptorVersion: 1,
		metadata: {
			name: asset.name,
			type: asset.type,
			size: asset.size,
			lastModified: asset.lastModified,
			duration: asset.duration,
			width: asset.width,
			height: asset.height,
			hasAudio: asset.hasAudio,
		},
	};
}

function nestedTemplateScene(): TScene {
	return {
		id: "nested-template-scene",
		name: "Nested template",
		isMain: false,
		order: 0,
		tracks: {
			main: {
				id: "nested-main",
				name: "Nested main",
				type: "video",
				elements: [
					{
						type: "video",
						id: "nested-media",
						name: "Nested media",
						mediaId: "old-video",
						startTime: t(0),
						duration: t(240_000),
						trimStart: t(0),
						trimEnd: t(0),
						params: {},
						futureNestedField: { keep: true },
					} as unknown as VideoElement,
				],
				muted: false,
				hidden: false,
			},
			overlay: [
				{
					id: "nested-text-track",
					name: "Nested text",
					type: "text",
					elements: [
						{
							type: "text",
							id: "nested-text",
							name: "Nested title",
							startTime: t(0),
							duration: t(240_000),
							trimStart: t(0),
							trimEnd: t(0),
							params: { content: "Original title" },
						},
					],
					hidden: false,
				},
			],
			audio: [],
		},
		bookmarks: [],
		createdAt: new Date(0),
		updatedAt: new Date(0),
	};
}

function sceneFixture(): TScene {
	const templateScene = nestedTemplateScene();
	const tracks: SceneTracks = {
		main: {
			id: "main-track",
			name: "Main",
			type: "video",
			elements: [
				{
					type: "video",
					id: "video-element",
					name: "Original video",
					mediaId: "old-video",
					startTime: t(0),
					duration: t(240_000),
					trimStart: t(0),
					trimEnd: t(0),
					sourceDuration: t(1_200_000),
					params: { opacity: 1 },
					futureField: { preserve: "video" },
				} as unknown as VideoElement,
			],
			muted: false,
			hidden: false,
		},
		overlay: [
			{
				id: "text-track",
				name: "Text",
				type: "text",
				elements: [
					{
						type: "text",
						id: "text-element",
						name: "Authoring text",
						startTime: t(0),
						duration: t(240_000),
						trimStart: t(0),
						trimEnd: t(0),
						params: { content: "Hello" },
						effects: [],
						editable: true,
						futureTextField: { preserve: true },
					} as unknown as TextElement,
				],
				hidden: false,
			},
			{
				id: "template-track",
				name: "Templates",
				type: "video",
				elements: [
					{
						type: "template-clip",
						id: "template-element",
						name: "Template clip",
						templateId: templateScene.id,
						templateScene,
						templateMeta: {
							name: "Nested template",
							thumbnail: "",
							editableTexts: [
								{
									elementId: "nested-text",
									name: "Title",
									currentText: "Original title",
								},
							],
							replaceableMedia: [
								{
									elementId: "nested-media",
									name: "Media",
									type: "video",
									currentAsset: "old-video",
								},
							],
						},
						textOverrides: {},
						mediaOverrides: {},
						mediaTrimStartOverrides: {},
						startTime: t(0),
						duration: t(240_000),
						trimStart: t(0),
						trimEnd: t(0),
						params: {},
						futureTemplateField: { preserve: "template" },
					} as unknown as TemplateClipElement,
				],
				muted: false,
				hidden: false,
			},
		],
		audio: [],
	};
	return {
		id: "scene-main",
		name: "Main scene",
		isMain: true,
		order: 0,
		tracks,
		bookmarks: [],
		createdAt: new Date(0),
		updatedAt: new Date(0),
	};
}

function documentFixture(
	scene: TScene,
	assets: readonly MediaAsset[],
): ProjectDocument {
	return {
		projectId: "project-intents",
		schemaVersion: 2,
		revision: { counter: 0, hash: HASH },
		metadata: {
			title: "Element intents",
			createdAtMs: 0,
			updatedAtMs: 0,
			host: { platform: "web", appVersion: "test" },
		},
		providers: {},
		media: assets.map(mediaRef),
		timeline: {
			durationMicroseconds: 2_000_000,
			frameRateNumerator: 30,
			frameRateDenominator: 1,
			sampleRate: 48_000,
			channels: 2,
		},
		scenes: [
			{
				sceneId: scene.id,
				ownerFeatureId: "rimecut.timeline",
				payloadSchemaVersion: 1,
				payloadHash: HASH,
				payload: JSON.parse(JSON.stringify(scene)),
			},
		],
		currentSceneId: scene.id,
	};
}

async function bytes(asset: MediaAsset): Promise<number[]> {
	if (asset.source.kind !== "file") return [];
	return [...new Uint8Array(await asset.source.file.arrayBuffer())];
}

async function fixture() {
	const scene = sceneFixture();
	const oldVideo = sourceAsset("old-video", 10);
	const longVideo = sourceAsset("long-video", 10);
	const shortVideo = sourceAsset("short-video", 1);
	const document = documentFixture(scene, [oldVideo, longVideo, shortVideo]);
	const engine = createInMemoryEngine({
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
		editExecutor: async (draft, command) =>
			JSON.parse(
				executeTimelineEditJson(JSON.stringify(draft), JSON.stringify(command)),
			) as never,
	});
	const session = await engine.openSession({ document });
	const adapter = createHeadlessProjectAdapter(session);
	let project: TProject = {
		version: 1,
		metadata: {
			id: document.projectId,
			name: document.metadata.title,
			duration: 2_000_000 as never,
			createdAt: new Date(0),
			updatedAt: new Date(0),
		},
		settings: {
			fps: { numerator: 30, denominator: 1 },
			canvasSize: { width: 1920, height: 1080 },
			background: { type: "color", color: "#000000" },
		},
		scenes: [scene],
		currentSceneId: scene.id,
	};
	const editor = Object.create(null) as EditorCore;
	let dirty = 0;
	Object.assign(editor, {
		project: {
			getActive: () => project,
			getActiveOrNull: () => project,
			setActiveProject: ({ project: next }: { project: TProject }) => {
				project = next;
			},
		},
		save: { markDirty: () => dirty++ },
		playback: { getCurrentTime: () => 0 },
		timeline: { discardPreview: () => undefined },
	});
	const scenes = new ScenesManager(editor);
	const selection = new SelectionManager(editor);
	const command = new CommandManager(editor);
	const media = new MediaManager(editor);
	const timeline = new TimelineManager(editor);
	Object.assign(editor, { scenes, selection, command, media, timeline });
	scenes.initializeScenes({ scenes: [scene], currentSceneId: scene.id });
	scenes.attachHeadlessSession(adapter);
	media.attachHeadlessSession(adapter);
	media.setAssets({ assets: [oldVideo, longVideo, shortVideo] });
	const stored = new Map<string, MediaAsset>();
	const save = spyOn(storageService, "saveMediaAsset").mockImplementation(
		async ({ mediaAsset }) => {
			stored.set(mediaAsset.id, mediaAsset);
		},
	);
	const remove = spyOn(storageService, "deleteMediaAsset").mockImplementation(
		async ({ id }) => {
			stored.delete(id);
		},
	);
	const load = spyOn(storageService, "loadMediaAsset").mockImplementation(
		async ({ id }) => stored.get(id) ?? null,
	);
	const all = spyOn(storageService, "loadAllMediaAssets").mockImplementation(
		async () => [...stored.values()],
	);
	const appliedCommands: unknown[] = [];
	const apply = session.apply.bind(session);
	session.apply = (next) => {
		appliedCommands.push(structuredClone(next));
		return apply(next);
	};
	return {
		scene,
		session,
		adapter,
		editor,
		timeline,
		command,
		media,
		selection,
		oldVideo,
		longVideo,
		shortVideo,
		stored,
		appliedCommands,
		dirty: () => dirty,
		dispose: async () => {
			media.attachHeadlessSession(null);
			scenes.attachHeadlessSession(null);
			await session.dispose();
			save.mockRestore();
			remove.mockRestore();
			load.mockRestore();
			all.mockRestore();
		},
	};
}
let currentDispose: (() => Promise<void>) | undefined;
afterEach(async () => {
	await currentDispose?.();
	currentDispose = undefined;
});

function sceneTracks(snapshot: ProjectDocument): SceneTracks {
	const payload = snapshot.scenes[0]?.payload as unknown as TScene;
	return payload.tracks;
}

test("an asynchronous clip edit merges only its result and rejects stale or cancelled work", async () => {
	const f = await fixture();
	currentDispose = f.dispose;
	const ref = { trackId: "main-track", elementId: "video-element" };
	f.selection.setSelectedElements({ elements: [ref] });
	const capture = () => {
		const edit = f.timeline.captureSelectedElementEdit(ref);
		if (!edit) throw new Error("Expected selected clip");
		return edit;
	};
	const signal = new AbortController().signal;
	const initial = capture();
	const stale = capture();
	expect(await initial.mergeParams({ "gyro.fov": 0.63 }, signal)).toBe(true);
	const result = await f.session.snapshot();
	expect(element(result, ref.trackId, ref.elementId)?.params).toEqual({
		...initial.params,
		"gyro.fov": 0.63,
	});
	expect(await stale.mergeParams({ "gyro.fov": 0.1 }, signal)).toBe(false);
	const beforeUndo = capture();
	await f.command.undo();
	expect(await beforeUndo.mergeParams({ "gyro.fov": 0.1 }, signal)).toBe(false);
	const beforeSwitch = capture();
	f.selection.setSelectedElements({ elements: [] });
	f.selection.setSelectedElements({ elements: [ref] });
	expect(await beforeSwitch.mergeParams({ "gyro.fov": 0.1 }, signal)).toBe(
		false,
	);
	const cancel = new AbortController();
	const pending = capture().mergeParams({ "gyro.fov": 0.1 }, cancel.signal);
	cancel.abort();
	expect(await pending).toBe(false);
	expect(
		element(await f.session.snapshot(), ref.trackId, ref.elementId)?.params,
	).toEqual(initial.params);
});

function element(
	snapshot: ProjectDocument,
	trackId: string,
	elementId: string,
) {
	const tracks = sceneTracks(snapshot);
	const track = [...tracks.overlay, tracks.main, ...tracks.audio].find(
		(candidate) => candidate.id === trackId,
	);
	return track?.elements.find((candidate) => candidate.id === elementId);
}

test("replaces existing media through the real adapter, preserves raw fields, and restores exact selection on undo/redo", async () => {
	const f = await fixture();
	currentDispose = f.dispose;
	f.selection.setSelectedElements({
		elements: [{ trackId: "main-track", elementId: "video-element" }],
	});
	const before = await f.session.snapshot();
	await f.timeline.editElement({
		trackId: "main-track",
		elementId: "video-element",
		intent: {
			action: "replace-media",
			mediaId: "long-video",
			mediaType: "video",
			trimStart: t(120_000),
			trimEnd: t(0),
		},
	});
	const changed = await f.session.snapshot();
	const changedElement = element(changed, "main-track", "video-element");
	expect(changedElement).toMatchObject({
		mediaId: "long-video",
		trimStart: 120_000,
		futureField: { preserve: "video" },
	});
	expect(f.command.historyLength).toBe(1);
	expect(f.selection.getSelectedElements()).toEqual([
		{ trackId: "main-track", elementId: "video-element" },
	]);
	await f.command.undo();
	expect(await f.session.snapshot()).toEqual(
		expect.objectContaining({
			...before,
			revision: expect.anything(),
		}),
	);
	expect(f.selection.getSelectedElements()).toEqual([
		{ trackId: "main-track", elementId: "video-element" },
	]);
	await f.command.redo();
	expect(
		element(await f.session.snapshot(), "main-track", "video-element"),
	).toMatchObject({
		mediaId: "long-video",
		trimStart: 120_000,
		futureField: { preserve: "video" },
	});
	expect(f.selection.getSelectedElements()).toEqual([
		{ trackId: "main-track", elementId: "video-element" },
	]);
});

test("imports a replacement with MediaManager in one v2 transaction and retains bytes through history", async () => {
	const f = await fixture();
	currentDispose = f.dispose;
	f.selection.setSelectedElements({
		elements: [{ trackId: "main-track", elementId: "video-element" }],
	});
	const replacement = sourceAsset("imported-replacement", 8);
	const beforeBytes = await bytes(replacement);
	const start = f.appliedCommands.length;
	const replaced = await f.timeline.importAndReplaceMedia({
		trackId: "main-track",
		elementId: "video-element",
		prepare: async () => replacement,
	});
	expect(replaced).toBe(true);
	const calls = f.appliedCommands.slice(start) as Array<{
		kind: string;
		payload?: {
			payloadVersion?: number;
			history?: string;
			operations?: Array<{ op: string }>;
		};
	}>;
	expect(calls).toHaveLength(1);
	expect(calls[0]).toMatchObject({
		kind: "project.transaction",
		payload: {
			payloadVersion: 2,
			history: "record",
			operations: [{ op: "media.import" }, { op: "scene.edit-timeline" }],
		},
	});
	expect(
		element(await f.session.snapshot(), "main-track", "video-element"),
	).toMatchObject({
		mediaId: replacement.id,
		trimStart: t(0),
		trimEnd: t(0),
	});
	expect(await bytes(f.stored.get(replacement.id)!)).toEqual(beforeBytes);
	expect(f.command.historyLength).toBe(1);
	await f.command.undo();
	expect(
		element(await f.session.snapshot(), "main-track", "video-element"),
	).toMatchObject({
		mediaId: "old-video",
	});
	expect(await bytes(f.stored.get(replacement.id)!)).toEqual(beforeBytes);
	await f.command.redo();
	expect(
		element(await f.session.snapshot(), "main-track", "video-element"),
	).toMatchObject({
		mediaId: replacement.id,
	});
});

test("sets and clears declared template text/media overrides without touching nested raw fields", async () => {
	const f = await fixture();
	currentDispose = f.dispose;
	await f.timeline.editElement({
		trackId: "template-track",
		elementId: "template-element",
		intent: {
			action: "set-template-override",
			targetElementId: "nested-text",
			override: { kind: "text", value: "Changed title" },
		},
	});
	await f.timeline.editElement({
		trackId: "template-track",
		elementId: "template-element",
		intent: {
			action: "set-template-override",
			targetElementId: "nested-media",
			override: { kind: "media", mediaId: "long-video", trimStart: 60_000 },
		},
	});
	let changed = element(
		await f.session.snapshot(),
		"template-track",
		"template-element",
	);
	expect(changed).toMatchObject({
		textOverrides: { "nested-text": "Changed title" },
		mediaOverrides: { "nested-media": "long-video" },
		mediaTrimStartOverrides: { "nested-media": 60_000 },
		futureTemplateField: { preserve: "template" },
	});
	await f.timeline.editElement({
		trackId: "template-track",
		elementId: "template-element",
		intent: {
			action: "set-template-override",
			targetElementId: "nested-media",
			override: null,
		},
	});
	changed = element(
		await f.session.snapshot(),
		"template-track",
		"template-element",
	);
	expect(changed).toMatchObject({
		textOverrides: { "nested-text": "Changed title" },
		mediaOverrides: {},
		mediaTrimStartOverrides: {},
	});
	await f.timeline.editElement({
		trackId: "template-track",
		elementId: "template-element",
		intent: {
			action: "set-template-override",
			targetElementId: "nested-text",
			override: null,
		},
	});
	changed = element(
		await f.session.snapshot(),
		"template-track",
		"template-element",
	);
	expect(changed).toMatchObject({
		textOverrides: {},
		mediaOverrides: {},
		mediaTrimStartOverrides: {},
	});
});

test("sets and removes text animation config while retaining overshoot easing and unknown text fields", async () => {
	const f = await fixture();
	currentDispose = f.dispose;
	const config = {
		entrance: {
			type: "bounce-in" as const,
			duration: 24_000,
			stagger: 1_200,
			unit: "character" as const,
			easing: [0.25, 1.4, 0.5, 1] as const,
		},
	};
	await f.timeline.editElement({
		trackId: "text-track",
		elementId: "text-element",
		intent: { action: "set-text-animation", config },
	});
	let changed = element(
		await f.session.snapshot(),
		"text-track",
		"text-element",
	);
	expect(changed).toMatchObject({
		textAnimation: config,
		futureTextField: { preserve: true },
	});
	await f.timeline.editElement({
		trackId: "text-track",
		elementId: "text-element",
		intent: { action: "set-text-animation", config: null },
	});
	changed = element(await f.session.snapshot(), "text-track", "text-element");
	if (!changed) throw new Error("text element snapshot missing after clear");
	expect("textAnimation" in changed).toBe(false);
});

test("wrong-track and short-media failures leave document, history, selection, and retained bytes unchanged", async () => {
	const f = await fixture();
	currentDispose = f.dispose;
	const before = await f.session.snapshot();
	const beforeSelection = [
		{ trackId: "main-track", elementId: "video-element" },
	];
	f.selection.setSelectedElements({ elements: beforeSelection });
	const originalBytes = await bytes(f.oldVideo);
	await expect(
		f.timeline.editElement({
			trackId: "wrong-track",
			elementId: "video-element",
			intent: {
				action: "replace-media",
				mediaId: "long-video",
				mediaType: "video",
				trimStart: t(0),
				trimEnd: t(0),
			},
		}),
	).rejects.toThrow();
	await expect(
		f.timeline.editElement({
			trackId: "main-track",
			elementId: "video-element",
			intent: {
				action: "replace-media",
				mediaId: "short-video",
				mediaType: "video",
				trimStart: t(0),
				trimEnd: t(0),
			},
		}),
	).rejects.toThrow();
	expect(await f.session.snapshot()).toEqual(before);
	expect(f.command.historyLength).toBe(0);
	expect(f.selection.getSelectedElements()).toEqual(beforeSelection);
	expect(await bytes(f.oldVideo)).toEqual(originalBytes);
	expect(f.stored.size).toBe(0);
});

test("a late prepared replacement is rejected without clobbering a newer UI edit or media bytes", async () => {
	const f = await fixture();
	currentDispose = f.dispose;
	let release!: () => void;
	let markPrepareStarted!: () => void;
	const prepareStarted = new Promise<void>((resolve) => {
		markPrepareStarted = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const lateAsset = sourceAsset("late-replacement", 8);
	const pending = f.timeline.importAndReplaceMedia({
		trackId: "main-track",
		elementId: "video-element",
		prepare: async () => {
			markPrepareStarted();
			await gate;
			return lateAsset;
		},
	});
	await prepareStarted;
	await f.timeline.editElement({
		trackId: "text-track",
		elementId: "text-element",
		intent: {
			action: "set-text-animation",
			config: {
				entrance: {
					type: "wave",
					duration: 12_000,
					stagger: 0,
					unit: "word",
					easing: [0.2, 0, 0.8, 1],
				},
			},
		},
	});
	const newer = await f.session.snapshot();
	const newerSelection = [{ trackId: "text-track", elementId: "text-element" }];
	f.selection.setSelectedElements({ elements: newerSelection });
	release();
	await expect(pending).rejects.toThrow("target changed");
	expect(await f.session.snapshot()).toEqual(newer);
	expect(f.command.historyLength).toBe(1);
	expect(f.selection.getSelectedElements()).toEqual(newerSelection);
	expect(f.stored.has(lateAsset.id)).toBe(false);
	expect(f.media.getAssets().map((asset) => asset.id)).toEqual([
		"old-video",
		"long-video",
		"short-video",
	]);
});
