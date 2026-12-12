import { join } from "node:path";
import { readFileSync } from "node:fs";
import { expect } from "@wdio/globals";
import { parseTimelineEditCommand } from "@rimecut/api/headless";
import type { EditorCore } from "../../../apps/web/src/core";
import type {
	ElementRef,
	SceneTracks,
	TimelineTrack,
} from "../../../apps/web/src/lib/timeline";
import { prepareWindowsProject } from "../helpers/windows-history";
import {
	expectSettledWorkerEdit,
	observeWorkerEdits,
	readWorkerEdits,
} from "../helpers/worker-observer";

const SUBTITLE_FIXTURE = join(process.cwd(), "fixtures", "native-subtitle.srt");

type EditorWindow = Window & { __rimecutEditor?: EditorCore };
type State = {
	tracks: SceneTracks;
	rawTracks: unknown;
	selected: ElementRef[];
	revision: number;
	historyLength: number;
	redoLength: number;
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
					rawTracks: structuredClone(sessionScene.tracks),
					selected: editor.selection.getSelectedElements(),
					revision: snapshot.revision.counter,
					historyLength: editor.command.getHistoryEntries().length,
					redoLength: editor.command.getRedoEntries().length,
				});
			})().catch((error) => done({ error: String(error) }));
		},
	);
	if ("error" in result) throw new Error(result.error);
	return result;
}

async function batchSince(start: number) {
	await expectSettledWorkerEdit(start, "timeline.batch");
	const requests = (await readWorkerEdits())
		.slice(start)
		.filter(
			(entry) =>
				entry.direction === "request" && entry.method === "executeEdit",
		)
		.map((entry) => {
			if (
				!entry.payload ||
				typeof entry.payload !== "object" ||
				!("command" in entry.payload)
			)
				throw new Error("Worker edit payload missing command");
			const command = parseTimelineEditCommand(entry.payload.command);
			if (!command)
				throw new Error("Worker received an untyped subtitle command");
			return command;
		});
	if (requests.length !== 1)
		throw new Error("subtitle import must dispatch one timeline.batch command");
	const command = requests[0];
	if (!command || command.kind !== "timeline.batch")
		throw new Error("subtitle import must dispatch one timeline.batch command");
	return command;
}

function textTrack(
	tracks: SceneTracks,
	id: string,
): Extract<TimelineTrack, { type: "text" }> {
	const track = tracks.overlay.find((candidate) => candidate.id === id);
	if (!track || track.type !== "text")
		throw new Error(`text track ${id} missing`);
	return track;
}

async function historyAndReopen(before: State, after: State): Promise<void> {
	await browser.keys(["Control", "z"]);
	await browser.waitUntil(
		async () => (await state()).revision > after.revision,
		{ timeout: 30_000 },
	);
	const undone = await state();
	expect(undone.tracks).toEqual(before.tracks);
	expect(undone.rawTracks).toEqual(before.rawTracks);
	expect(undone.selected).toEqual(before.selected);
	expect(undone.historyLength).toBe(before.historyLength);
	expect(undone.redoLength).toBe(before.redoLength + 1);

	await browser.keys(["Control", "Shift", "z"]);
	await browser.waitUntil(
		async () => (await state()).revision > undone.revision,
		{ timeout: 30_000 },
	);
	const redone = await state();
	expect(redone.tracks).toEqual(after.tracks);
	expect(redone.rawTracks).toEqual(after.rawTracks);
	expect(redone.selected).toEqual(after.selected);
	expect(redone.historyLength).toBe(after.historyLength);

	await browser.refresh();
	await $('[data-testid="timeline-element"]').waitForExist({ timeout: 30_000 });
	const reopened = await state();
	expect(reopened.tracks).toEqual(after.tracks);
	expect(reopened.rawTracks).toEqual(after.rawTracks);
	expect(reopened.historyLength).toBe(0);
	expect(reopened.redoLength).toBe(0);
}

describe("Native production subtitle import", () => {
	it("imports a local SRT through the captions file input with one batch, history, persistence and screenshots", async () => {
		await prepareWindowsProject();
		await $('[data-testid="assets-tab-captions"]').click();
		const input = await $('input[type="file"][accept=".srt,.ass"]');
		await input.waitForExist({ timeout: 15_000 });
		const before = await state();
		await observeWorkerEdits();
		const start = (await readWorkerEdits()).length;
		await browser.execute(
			(fileName: string, text: string) => {
				const fileInput = document.querySelector<HTMLInputElement>(
					'input[type="file"][accept=".srt,.ass"]',
				);
				if (!fileInput) throw new Error("subtitle file input missing");
				const file = new File([text], fileName, {
					type: "application/x-subrip",
				});
				const transfer = new DataTransfer();
				transfer.items.add(file);
				fileInput.files = transfer.files;
				fileInput.dispatchEvent(new Event("change", { bubbles: true }));
			},
			"native-subtitle.srt",
			readFileSync(SUBTITLE_FIXTURE, "utf8"),
		);
		const command = await batchSince(start);
		const after = await state();
		expect(after.revision).toBe(before.revision + 1);
		expect(after.historyLength).toBe(before.historyLength + 1);
		expect(command.payload.operations).toHaveLength(3);
		expect(command.payload.operations.map(({ kind }) => kind)).toEqual([
			"timeline.add-track",
			"timeline.insert",
			"timeline.insert",
		]);
		const add = command.payload.operations[0];
		if (add.kind !== "timeline.add-track")
			throw new Error("text track add missing");
		expect(add.payload).toMatchObject({ type: "text", displayIndex: 0 });
		const trackId = add.payload.trackId;
		const imported = textTrack(after.tracks, trackId);
		expect(imported.elements).toHaveLength(2);
		expect(
			imported.elements.map(({ startTime, duration }) => [startTime, duration]),
		).toEqual([
			[30_000, 150_000],
			[240_000, 90_000],
		]);
		expect(imported.elements.map(({ params }) => params.content)).toEqual([
			"First native caption",
			"Second native caption",
		]);
		expect(after.selected).toEqual([
			{ trackId, elementId: imported.elements.at(-1)?.id },
		]);
		expect(after.rawTracks).toEqual(after.tracks);
		expect(before.tracks.main).toEqual(after.tracks.main);
		if (process.env.RIMECUT_E2E_RESULTS)
			await browser.saveScreenshot(
				join(process.env.RIMECUT_E2E_RESULTS, "native-subtitle-import.png"),
			);
		await historyAndReopen(before, after);
		if (process.env.RIMECUT_E2E_RESULTS)
			await browser.saveScreenshot(
				join(process.env.RIMECUT_E2E_RESULTS, "native-subtitle-reopen.png"),
			);
	});
});
