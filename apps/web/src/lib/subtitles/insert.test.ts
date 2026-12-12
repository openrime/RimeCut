import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { executeTimelineEditJson } from "rimecut-wasm";
import {
	createInMemoryEngine,
	type EditOutcome,
	type HeadlessSession,
	type ProjectDocument,
} from "@rimecut/api/headless/host";
import type { EditorCore } from "@/core";
import { CommandManager } from "@/core/managers/commands";
import { createHeadlessProjectAdapter } from "@/core/managers/headless-project-adapter";
import { ScenesManager } from "@/core/managers/scenes-manager";
import { SelectionManager } from "@/core/managers/selection-manager";
import { TimelineManager } from "@/core/managers/timeline-manager";
import type { TScene, TimelineTrack } from "@/lib/timeline";
import { mediaTimeFromSeconds } from "@/lib/wasm";
import { insertCaptionChunksAsTextTrack } from "./insert";
import type { SubtitleCue } from "./types";
import seed from "../../../../../packages/api/__tests__/fixtures/timeline-edit-conformance.golden.json";

type MeasurementContext = {
	font: string;
	letterSpacing: string;
	measureText: (value: string) => {
		width: number;
		actualBoundingBoxAscent: number;
		actualBoundingBoxDescent: number;
	};
};

const originalDocument = Reflect.get(globalThis, "document");

beforeAll(() => {
	const context: MeasurementContext = {
		font: "",
		letterSpacing: "",
		measureText: (value) => ({
			width: value.length * 10,
			actualBoundingBoxAscent: 8,
			actualBoundingBoxDescent: 2,
		}),
	};
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: { createElement: () => ({ getContext: () => context }) },
	});
});

afterAll(() => {
	if (originalDocument === undefined)
		Reflect.deleteProperty(globalThis, "document");
	else
		Object.defineProperty(globalThis, "document", {
			configurable: true,
			value: originalDocument,
		});
});

function sceneFromDocument(document: ProjectDocument): TScene {
	const payload = document.scenes[0]?.payload;
	if (!payload || typeof payload !== "object" || !("scenePayload" in payload))
		throw new Error("conformance fixture scene payload missing");
	const scene = structuredClone(payload.scenePayload) as unknown as TScene;
	return {
		...scene,
		createdAt: new Date(scene.createdAt),
		updatedAt: new Date(scene.updatedAt),
	};
}

function documentFixture(): ProjectDocument {
	const document = structuredClone(seed.seed) as unknown as ProjectDocument;
	const scene = sceneFromDocument(document) as TScene & Record<string, unknown>;
	const main = scene.tracks.main as TimelineTrack & Record<string, unknown>;
	const source = main.elements[0] as unknown as Record<string, unknown>;
	main.futureTrackMetadata = { source: "subtitle-regression", revision: 7 };
	source.futureElementMetadata = { nested: ["preserve", true, 3] };
	(
		document.scenes[0]?.payload as unknown as Record<string, unknown>
	).scenePayload = scene;
	const firstRef = document.scenes[0];
	if (!firstRef) throw new Error("conformance fixture scene reference missing");
	const replacementSceneId = "scene-replacement";
	const replacement = {
		...firstRef,
		sceneId: replacementSceneId,
		payload: {
			...firstRef.payload,
			scenePayload: { ...scene, id: replacementSceneId },
		},
	};
	return {
		...document,
		scenes: [...document.scenes, replacement],
		currentSceneId: firstRef.sceneId,
	};
}

type Gate = { entered: Promise<void>; release: () => void };

async function harness(): Promise<{
	editor: EditorCore;
	session: HeadlessSession;
	document: ProjectDocument;
	commands: unknown[];
	pause: () => Gate;
	dispose: () => Promise<void>;
}> {
	const document = documentFixture();
	const initialScene = sceneFromDocument(document);
	const commands: unknown[] = [];
	let gate: { entered: () => void; released: Promise<void> } | undefined;
	const session = await createInMemoryEngine({
		editExecutor: async (draft, command) => {
			commands.push(structuredClone(command));
			const pending = gate;
			gate = undefined;
			if (pending) {
				pending.entered();
				await pending.released;
			}
			return JSON.parse(
				executeTimelineEditJson(JSON.stringify(draft), JSON.stringify(command)),
			) as EditOutcome;
		},
	}).openSession({ document });
	let project = {
		metadata: { id: document.projectId },
		settings: {
			fps: { numerator: 30, denominator: 1 },
			canvasSize: { width: 1920, height: 1080 },
		},
	};
	const editor = Object.create(null) as EditorCore;
	Object.assign(editor, {
		project: {
			getActive: () => project,
			getActiveOrNull: () => project,
			setActiveProject: ({ project: value }: { project: typeof project }) => {
				project = value;
			},
			beginSettingsDraft: () => undefined,
			getSettingsDraft: () => null,
			discardSettingsDraft: () => undefined,
			consumeSettingsDraft: () => ({ after: project.settings }),
		},
		save: { markDirty: () => undefined },
		media: { getAssets: () => [] },
	});
	Object.assign(editor, {
		scenes: new ScenesManager(editor),
		selection: new SelectionManager(editor),
		command: new CommandManager(editor),
	});
	editor.scenes.initializeScenes({
		scenes: document.scenes.map((entry) =>
			sceneFromDocument({ ...document, scenes: [entry] }),
		),
		currentSceneId: initialScene.id,
	});
	editor.scenes.attachHeadlessSession(createHeadlessProjectAdapter(session));
	Object.assign(editor, { timeline: new TimelineManager(editor) });
	return {
		editor,
		session,
		document,
		commands,
		pause: () => {
			let enter!: () => void;
			let release!: () => void;
			const entered = new Promise<void>((resolve) => {
				enter = resolve;
			});
			const released = new Promise<void>((resolve) => {
				release = resolve;
			});
			gate = { entered: enter, released };
			return { entered, release };
		},
		dispose: async () => {
			editor.scenes.attachHeadlessSession(null);
			await session.dispose();
		},
	};
}

const captions: SubtitleCue[] = [
	{
		startTime: 0.25,
		duration: 1.25,
		text: "First caption",
		style: {
			fontFamily: "Arial",
			fontSize: 7,
			color: "#ff00ff",
			textAlign: "left",
			fontWeight: "normal",
			fontStyle: "italic",
			textDecoration: "underline",
			letterSpacing: 0.25,
			lineHeight: 1.2,
			background: { enabled: true, color: "#101010" },
			placement: {
				verticalAlign: "top",
				marginLeftRatio: 0.1,
				marginRightRatio: 0.2,
				marginVerticalRatio: 0.03,
			},
		},
	},
	{ startTime: 2, duration: 0.75, text: "Second caption" },
];

function scenePayload(snapshot: ProjectDocument): TScene {
	const payload = snapshot.scenes[0]?.payload;
	if (!payload || typeof payload !== "object" || !("scenePayload" in payload))
		throw new Error("scene payload missing");
	return payload.scenePayload as unknown as TScene;
}

describe("subtitle import through the production timeline adapter", () => {
	test("inserts one indexed text track batch through Rust/WASM and restores full selection history", async () => {
		const f = await harness();
		try {
			const before = await f.session.snapshot();
			const beforeScene = scenePayload(before);
			const trackId = await insertCaptionChunksAsTextTrack({
				editor: f.editor,
				captions,
			});
			expect(trackId).toBeString();
			if (!trackId) throw new Error("subtitle track was not created");
			expect(f.commands).toHaveLength(1);
			const command = f.commands[0] as {
				kind: string;
				payload: {
					operations: { kind: string; payload: Record<string, unknown> }[];
				};
			};
			expect(command.kind).toBe("timeline.batch");
			expect(command.payload.operations.map(({ kind }) => kind)).toEqual([
				"timeline.add-track",
				"timeline.insert",
				"timeline.insert",
			]);
			expect(command.payload.operations[0]?.payload).toMatchObject({
				type: "text",
				displayIndex: 0,
				trackId,
			});
			const after = await f.session.snapshot();
			const afterScene = scenePayload(after);
			const textTrack = afterScene.tracks.overlay.find(
				({ id }) => id === trackId,
			);
			if (!textTrack || textTrack.type !== "text")
				throw new Error("text track missing");
			expect(textTrack.elements).toHaveLength(2);
			expect(
				textTrack.elements.map(({ startTime, duration }) => [
					startTime,
					duration,
				]),
			).toEqual([
				[
					mediaTimeFromSeconds({ seconds: 0.25 }),
					mediaTimeFromSeconds({ seconds: 1.25 }),
				],
				[
					mediaTimeFromSeconds({ seconds: 2 }),
					mediaTimeFromSeconds({ seconds: 0.75 }),
				],
			]);
			expect(textTrack.elements.map(({ params }) => params.content)).toEqual([
				"First caption",
				"Second caption",
			]);
			expect(textTrack.elements[0]?.params).toMatchObject({
				content: "First caption",
				fontSize: 7,
				fontFamily: "Arial",
				color: "#ff00ff",
				textAlign: "left",
				fontWeight: "normal",
				fontStyle: "italic",
				textDecoration: "underline",
				letterSpacing: 0.25,
				lineHeight: 1.2,
				"background.enabled": true,
				"background.color": "#101010",
			});
			expect(textTrack.elements[1]?.params).toMatchObject({
				content: "Second caption",
				fontSize: 5,
				fontFamily: "Arial",
				color: "#ffffff",
				textAlign: "center",
				fontWeight: "bold",
				fontStyle: "normal",
				textDecoration: "none",
				letterSpacing: 0,
				lineHeight: 1.2,
				"background.enabled": false,
				"background.color": "#000000",
			});
			expect(
				afterScene.tracks.overlay.filter(({ id }) => id !== trackId),
			).toEqual(beforeScene.tracks.overlay);
			expect(afterScene.tracks.main).toEqual(beforeScene.tracks.main);
			expect(afterScene.tracks.audio).toEqual(beforeScene.tracks.audio);
			const lastTextElement = textTrack.elements.at(-1);
			if (!lastTextElement) throw new Error("last subtitle element missing");
			expect(
				(afterScene.tracks.main as TimelineTrack & Record<string, unknown>)
					.futureTrackMetadata,
			).toEqual({
				source: "subtitle-regression",
				revision: 7,
			});
			expect(
				(
					afterScene.tracks.main.elements[0] as unknown as Record<
						string,
						unknown
					>
				).futureElementMetadata,
			).toEqual({
				nested: ["preserve", true, 3],
			});
			expect(f.editor.selection.getSelectedElements()).toEqual([
				{ trackId, elementId: lastTextElement.id },
			]);
			expect(f.editor.command.historyLength).toBe(1);
			expect(after.revision.counter).toBe(before.revision.counter + 1);

			await f.editor.command.undo();
			const undone = await f.session.snapshot();
			expect(undone.scenes).toEqual(before.scenes);
			expect(f.editor.selection.getSelectedElements()).toEqual([]);
			expect(f.editor.command.historyLength).toBe(0);
			expect(f.editor.command.getRedoEntries()).toHaveLength(1);
			await f.editor.command.redo();
			const redone = await f.session.snapshot();
			expect(redone.scenes).toEqual(after.scenes);
			expect(f.editor.selection.getSelectedElements()).toEqual([
				{ trackId, elementId: lastTextElement.id },
			]);
			expect(f.editor.command.historyLength).toBe(1);
		} finally {
			await f.dispose();
		}
	});

	test("empty captions are a no-op and a late invalid cue rejects atomically", async () => {
		const f = await harness();
		try {
			const before = await f.session.snapshot();
			expect(
				await insertCaptionChunksAsTextTrack({
					editor: f.editor,
					captions: [],
				}),
			).toBeNull();
			expect(await f.session.snapshot()).toEqual(before);
			expect(f.commands).toHaveLength(0);
			expect(f.editor.command.historyLength).toBe(0);
			const invalid = { ...captions[0]!, startTime: 3, duration: 0 };
			await expect(
				insertCaptionChunksAsTextTrack({
					editor: f.editor,
					captions: [captions[0]!, invalid],
				}),
			).rejects.toThrow();
			expect(await f.session.snapshot()).toEqual(before);
			expect(f.editor.scenes.getActiveScene().tracks.overlay).toEqual(
				scenePayload(before).tracks.overlay,
			);
			expect(f.editor.command.historyLength).toBe(0);
			expect(f.editor.selection.getSelectedElements()).toEqual([]);
		} finally {
			await f.dispose();
		}
	});

	for (const origin of ["scene", "session"] as const) {
		test(`stale ${origin} completion cannot clobber current UI`, async () => {
			const f = await harness();
			const pendingGate = f.pause();
			const pending = insertCaptionChunksAsTextTrack({
				editor: f.editor,
				captions,
			});
			let replacementSession: HeadlessSession | undefined;
			try {
				// Surface early dispatch rejection instead of waiting forever for an
				// executor gate that was never entered.
				await Promise.race([
					pendingGate.entered,
					pending.then(() => {
						throw new Error(
							"Subtitle insertion completed before entering its gate",
						);
					}),
				]);
				const original = f.editor.scenes.getActiveScene();
				if (origin === "scene") {
					// Move the UI to another canonical scene while the old scene's
					// edit is in flight; do not invent a scene absent from the Session.
					const canonical = await f.session.snapshot();
					expect(canonical.scenes.map(({ sceneId }) => sceneId)).toContain(
						"scene-replacement",
					);
					f.editor.scenes.initializeScenes({
						scenes: f.editor.scenes.getScenes(),
						currentSceneId: "scene-replacement",
					});
				} else {
					replacementSession = await createInMemoryEngine({
						editExecutor: async (draft, command) =>
							JSON.parse(
								executeTimelineEditJson(
									JSON.stringify(draft),
									JSON.stringify(command),
								),
							) as EditOutcome,
					}).openSession({ document: documentFixture() });
					f.editor.scenes.attachHeadlessSession(
						createHeadlessProjectAdapter(replacementSession),
					);
				}
				pendingGate.release();
				await pending;
				expect(f.editor.command.historyLength).toBe(origin === "scene" ? 1 : 0);
				if (origin === "scene") {
					expect(f.editor.command.getHistoryEntries()[0]).toMatchObject({
						sceneId: original.id,
						previousSceneId: original.id,
					});
				}
				expect(f.editor.selection.getSelectedElements()).toEqual([]);
				expect(f.editor.scenes.getActiveScene().id).toBe(
					origin === "scene" ? "scene-replacement" : original.id,
				);
			} finally {
				pendingGate.release();
				await pending.catch(() => undefined);
				await replacementSession?.dispose();
				await f.dispose();
			}
		});
	}
});
