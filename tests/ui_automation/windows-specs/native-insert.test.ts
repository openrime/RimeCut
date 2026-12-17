import { join } from "node:path";
import { parseTimelineEditCommand } from "@rimecut/api/headless";
import type { EditorCore } from "../../../apps/web/src/core";
import type { TProjectSettings } from "../../../apps/web/src/lib/project/types";
import type {
	CreateTimelineElement,
	ElementRef,
	SceneTracks,
} from "../../../apps/web/src/lib/timeline";
import type { MediaTime } from "../../../apps/web/src/lib/wasm";
import {
	clearAppState,
	importMedia,
	MEDIA_IMPORT_BUTTON_SELECTOR,
	waitForMediaItem,
} from "../helpers/editor";
import { WINDOWS_FIXTURE } from "../helpers/windows-history";
import {
	expectSettledWorkerEdit,
	observeWorkerEdits,
	readWorkerEdits,
} from "../helpers/worker-observer";

type EditorWindow = Window & { __rimecutEditor?: EditorCore };
type State = {
	tracks: SceneTracks;
	settings: TProjectSettings;
	selected: ElementRef[];
	revision: number;
	sessionSettings: unknown;
	sessionTimeline: unknown;
};
async function state(): Promise<State> {
	const result = await browser.executeAsync<State | { error: string }, []>(
		(done) => {
			void (async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				if (!editor) throw new Error("production editor missing");
				await editor.save.flush();
				const scene = editor.scenes.getActiveScene();
				const session = editor.getHeadlessSession();
				if (!session) throw new Error("production Session missing");
				const snapshot = await session.snapshot();
				const payload = snapshot.scenes.find(
					(entry) => entry.sceneId === scene.id,
				)?.payload;
				const sessionScene =
					payload && typeof payload === "object" && "scenePayload" in payload
						? payload.scenePayload
						: payload;
				if (
					!sessionScene ||
					typeof sessionScene !== "object" ||
					!("tracks" in sessionScene)
				)
					throw new Error("Session scene missing");
				if (
					JSON.stringify(sessionScene.tracks) !== JSON.stringify(scene.tracks)
				)
					throw new Error("UI tracks differ from Session");
				done({
					tracks: scene.tracks,
					settings: editor.project.getActive().settings,
					selected: editor.selection.getSelectedElements(),
					revision: snapshot.revision.counter,
					sessionSettings: snapshot.renderSettings,
					sessionTimeline: snapshot.timeline,
				});
			})().catch((error) => done({ error: String(error) }));
		},
	);
	if ("error" in result) throw new Error(result.error);
	return result;
}

async function setupWithoutTimelineClip() {
	await browser.url("/projects");
	await clearAppState();
	await browser.execute(() => {
		localStorage.setItem(
			"rimecut-locale",
			JSON.stringify({ state: { locale: "en" }, version: 0 }),
		);
		document.cookie =
			"rimecut-locale=en; path=/; max-age=31536000; SameSite=Lax";
	});
	await browser.refresh();
	await $('[data-testid="new-project-button"]').waitForExist({
		timeout: 30_000,
	});
	await $('[data-testid="new-project-button"]').click();
	await browser.waitUntil(
		async () =>
			/\/editor\/[^/]+/.test(new URL(await browser.getUrl()).pathname),
		{ timeout: 30_000 },
	);
	await $(MEDIA_IMPORT_BUTTON_SELECTOR).waitForExist({
		timeout: 30_000,
	});
	await importMedia(WINDOWS_FIXTURE, true);
	await waitForMediaItem(30_000);
}

async function commandSince(start: number) {
	await expectSettledWorkerEdit(start, "timeline.insert");
	const request = (await readWorkerEdits())
		.slice(start)
		.find(
			(entry) =>
				entry.direction === "request" && entry.method === "executeEdit",
		);
	if (
		!request?.payload ||
		typeof request.payload !== "object" ||
		!("command" in request.payload)
	)
		throw new Error("insert command missing");
	const command = parseTimelineEditCommand(request.payload.command);
	if (!command || command.kind !== "timeline.insert")
		throw new Error("typed insert missing");
	return command;
}

async function historyAndReopen(
	before: State,
	after: State,
	screenshot: string,
) {
	await browser.keys(["Control", "z"]);
	await browser.waitUntil(
		async () => (await state()).revision > after.revision,
		{ timeout: 30_000 },
	);
	const undone = await state();
	expect(undone.tracks).toEqual(before.tracks);
	expect(undone.settings).toEqual(before.settings);
	expect(undone.sessionSettings).toEqual(before.sessionSettings);
	expect(undone.sessionTimeline).toEqual(before.sessionTimeline);
	expect(undone.selected).toEqual(before.selected);
	await browser.keys(["Control", "Shift", "z"]);
	await browser.waitUntil(
		async () => (await state()).revision > undone.revision,
		{ timeout: 30_000 },
	);
	const redone = await state();
	expect(redone.tracks).toEqual(after.tracks);
	expect(redone.settings).toEqual(after.settings);
	expect(redone.selected).toEqual(after.selected);
	if (process.env.RIMECUT_E2E_RESULTS)
		await browser.saveScreenshot(
			join(process.env.RIMECUT_E2E_RESULTS, screenshot),
		);
	await browser.refresh();
	await $('[data-testid="timeline-element"]').waitForDisplayed({
		timeout: 30_000,
	});
	const reopened = await state();
	expect(reopened.tracks).toEqual(after.tracks);
	expect(reopened.settings).toEqual(after.settings);
}

async function insertText(trackId?: string, invalid = false) {
	const result = await browser.executeAsync<
		{ rejection?: string },
		[string | undefined]
	>((target, done) => {
		void (async () => {
			const editor = (window as EditorWindow).__rimecutEditor;
			if (!editor) throw new Error("production editor missing");
			const extension: Record<string, unknown> = {
				customInsertData: { label: "retained", nested: [1, true, "three"] },
			};
			const element: CreateTimelineElement = {
				type: "text",
				name: "Rich title",
				duration: 120_000 as MediaTime,
				startTime: 0 as MediaTime,
				trimStart: 0 as MediaTime,
				trimEnd: 0 as MediaTime,
				params: {
					content: "Hello insert",
					fontSize: 48,
					opacity: 0.8,
					"transform.positionX": 17,
					"transform.positionY": 23,
					fontFamily: "Arial",
					color: "#ffcc00",
				},
				effects: [],
				hidden: false,
				editable: true,
				...extension,
				animations: {
					opacity: {
						keys: [
							{
								id: "opacity-start",
								time: 0 as MediaTime,
								value: 0.2,
								segmentToNext: "linear",
								tangentMode: "auto",
							},
							{
								id: "opacity-end",
								time: 60_000 as MediaTime,
								value: 0.8,
								segmentToNext: "linear",
								tangentMode: "auto",
							},
						],
					},
				},
			};
			await editor.timeline.insertElement({
				placement: target
					? { mode: "explicit", trackId: target }
					: { mode: "auto", trackType: "text" },
				element,
			});
			done({});
		})().catch((error) => done({ rejection: String(error) }));
	}, trackId);
	if (!invalid && result.rejection) throw new Error(result.rejection);
	return result;
}

describe("Native production insert", () => {
	it("inserts the first imported video through an actual UI click with atomic settings, history and reopen", async () => {
		await setupWithoutTimelineClip();
		const before = await state();
		expect(before.tracks.main.elements).toEqual([]);
		expect(before.tracks.overlay).toEqual([]);
		expect(before.tracks.audio).toEqual([]);
		await observeWorkerEdits();
		const start = (await readWorkerEdits()).length;
		await $('[data-testid="add-to-timeline"]').click();
		const command = await commandSince(start);
		const after = await state();
		expect(after.revision).toBe(before.revision + 1);
		expect(after.tracks.main.elements).toHaveLength(1);
		const clip = after.tracks.main.elements[0];
		expect(clip.type).toBe("video");
		expect(command.payload.element.id).toBe(clip.id);
		expect(command.payload.elementData).toMatchObject({
			type: "video",
			name: clip.name,
			mediaId: "mediaId" in clip ? clip.mediaId : undefined,
			sourceDuration:
				"sourceDuration" in clip ? clip.sourceDuration : undefined,
			isSourceAudioEnabled: true,
			hidden: false,
		});
		expect(after.selected).toEqual([
			{ trackId: after.tracks.main.id, elementId: clip.id },
		]);
		expect(after.settings.canvasSize).toEqual({ width: 320, height: 240 });
		expect(after.settings.originalCanvasSize).toEqual({
			width: 320,
			height: 240,
		});
		expect(after.settings.fps).toEqual({ numerator: 30, denominator: 1 });
		expect(after.sessionSettings).toMatchObject({
			width: 320,
			height: 240,
			originalCanvasSize: { width: 320, height: 240 },
		});
		expect(after.sessionTimeline).toMatchObject({
			frameRateNumerator: 30,
			frameRateDenominator: 1,
		});
		await historyAndReopen(before, after, "native-insert-video.png");
	});

	it("preserves rich text, creates ordered tracks, permits explicit overlap, and rejects missing tracks without history", async () => {
		await setupWithoutTimelineClip();
		await observeWorkerEdits();
		const empty = await state();
		let start = (await readWorkerEdits()).length;
		await insertText();
		const firstCommand = await commandSince(start);
		const first = await state();
		expect(first.tracks.overlay).toHaveLength(1);
		const firstTrack = first.tracks.overlay[0];
		expect(firstTrack.type).toBe("text");
		expect(firstCommand.payload.elementData).toMatchObject({
			params: { content: "Hello insert", opacity: 0.8, fontSize: 48 },
			effects: [],
			hidden: false,
			editable: true,
			customInsertData: { label: "retained", nested: [1, true, "three"] },
		});
		expect(firstTrack.elements[0]).toMatchObject(
			firstCommand.payload.elementData ?? {},
		);
		expect(firstTrack.elements[0].animations).toEqual({
			opacity: {
				keys: [
					{
						id: "opacity-start",
						time: 0,
						value: 0.2,
						segmentToNext: "linear",
						tangentMode: "auto",
					},
					{
						id: "opacity-end",
						time: 60_000,
						value: 0.8,
						segmentToNext: "linear",
						tangentMode: "auto",
					},
				],
			},
		});
		expect(first.settings).toEqual(empty.settings);
		start = (await readWorkerEdits()).length;
		await insertText();
		await commandSince(start);
		const second = await state();
		expect(second.tracks.overlay).toHaveLength(2);
		expect(second.tracks.overlay[1]).toEqual(firstTrack);
		expect(second.selected).toEqual([
			{
				trackId: second.tracks.overlay[0].id,
				elementId: second.tracks.overlay[0].elements[0].id,
			},
		]);
		start = (await readWorkerEdits()).length;
		await insertText(firstTrack.id);
		const explicit = await commandSince(start);
		expect(explicit.payload.placement).toEqual({
			mode: "explicit",
			trackId: firstTrack.id,
		});
		const overlapping = await state();
		expect(overlapping.tracks.overlay).toHaveLength(2);
		expect(overlapping.tracks.overlay[1].elements).toHaveLength(2);
		const rejected = await insertText("missing-track", true);
		expect(rejected.rejection).toContain("explicit target track missing");
		expect(await state()).toEqual(overlapping);
		// One undo must remove the accepted overlapping insertion, not a rejection entry.
		await historyAndReopen(second, overlapping, "native-insert-text.png");
	});

	it("drops an imported asset onto a new track as one native batch with durable history", async () => {
		await setupWithoutTimelineClip();
		const before = await state();
		await observeWorkerEdits();
		const start = (await readWorkerEdits()).length;
		await browser.execute(() => {
			const source = document.querySelector<HTMLElement>(
				'[data-testid^="media-item-"] [draggable="true"]',
			);
			const timeline = document.querySelector<HTMLElement>(
				'section[aria-label="Timeline"]',
			);
			if (!source || !timeline) throw new Error("drag surface missing");
			const rect = timeline.getBoundingClientRect();
			const dataTransfer = new DataTransfer();
			source.dispatchEvent(
				new DragEvent("dragstart", {
					bubbles: true,
					cancelable: true,
					dataTransfer,
				}),
			);
			timeline.dispatchEvent(
				new DragEvent("dragover", {
					bubbles: true,
					cancelable: true,
					dataTransfer,
					clientX: rect.left + 300,
					clientY: rect.bottom - 25,
				}),
			);
		});
		await browser.execute(() => {
			const timeline = document.querySelector<HTMLElement>(
				'section[aria-label="Timeline"]',
			);
			if (!timeline) throw new Error("timeline surface missing");
			const rect = timeline.getBoundingClientRect();
			timeline.dispatchEvent(
				new DragEvent("drop", {
					bubbles: true,
					cancelable: true,
					dataTransfer: new DataTransfer(),
					clientX: rect.left + 300,
					clientY: rect.bottom - 25,
				}),
			);
			const source = document.querySelector<HTMLElement>(
				'[data-testid^="media-item-"] [draggable="true"]',
			);
			source?.dispatchEvent(new DragEvent("dragend", { bubbles: true }));
		});
		await $('[data-testid="timeline-element"]').waitForDisplayed({
			timeout: 30_000,
		});
		const after = await state();
		const requests = (await readWorkerEdits())
			.slice(start)
			.filter(
				(entry) =>
					entry.direction === "request" && entry.method === "executeEdit",
			);
		expect(requests).toHaveLength(1);
		await expectSettledWorkerEdit(start, "timeline.batch");
		expect(after.revision).toBe(before.revision + 1);
		expect(after.tracks.main.elements).toEqual([]);
		expect(after.tracks.overlay).toHaveLength(1);
		const track = after.tracks.overlay[0];
		expect(track.type).toBe("video");
		expect(track.elements).toHaveLength(1);
		expect(after.selected).toEqual([
			{ trackId: track.id, elementId: track.elements[0].id },
		]);
		expect(after.settings.canvasSize).toEqual({ width: 320, height: 240 });
		await historyAndReopen(before, after, "native-drag-new-track.png");
	});
});
