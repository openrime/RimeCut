import { join } from "node:path";
import {
	parseTimelineEditCommand,
	type TimelineEditCommand,
} from "@rimecut/api/headless";
import type { EditorCore } from "../../../apps/web/src/core";
import type {
	ElementRef,
	SceneTracks,
} from "../../../apps/web/src/lib/timeline";
import type { MediaTime } from "../../../apps/web/src/lib/wasm";
import {
	prepareWindowsProject,
	selectTimelineClip,
} from "../helpers/windows-history";
import {
	expectSettledWorkerEdit,
	observeWorkerEdits,
	readWorkerEdits,
} from "../helpers/worker-observer";

type EditorWindow = Window & { __rimecutEditor?: EditorCore };
type State = {
	tracks: SceneTracks;
	sessionTracks: unknown;
	selected: ElementRef[];
	revision: number;
	right: ElementRef[];
};

async function readState(
	action: "inspect" | "undo" | "redo" | "split" = "inspect",
): Promise<State> {
	const result = await browser.executeAsync<
		State | { error: string },
		[string]
	>((action, done) => {
		void (async () => {
			const editor = (window as EditorWindow).__rimecutEditor;
			if (!editor) throw new Error("production editor missing");
			let right: ElementRef[] = [];
			if (action === "undo") await editor.command.undo();
			if (action === "redo") await editor.command.redo();
			if (action === "split")
				right = await editor.timeline.splitElements({
					elements: editor.selection.getSelectedElements(),
					splitTime: 60_000 as MediaTime,
					retainSide: "both",
				});
			await editor.save.flush();
			const current = editor.scenes.getActiveScene();
			const session = editor.getHeadlessSession();
			if (!session) throw new Error("production Session missing");
			const snapshot = await session.snapshot();
			const payload = snapshot.scenes.find(
				(entry) => entry.sceneId === current.id,
			)?.payload;
			if (!payload || typeof payload !== "object")
				throw new Error("session scene missing");
			const scene = "scenePayload" in payload ? payload.scenePayload : payload;
			if (!scene || typeof scene !== "object" || !("tracks" in scene))
				throw new Error("session tracks missing");
			done({
				tracks: current.tracks,
				sessionTracks: scene.tracks,
				selected: editor.selection.getSelectedElements(),
				revision: snapshot.revision.counter,
				right,
			});
		})().catch((error) => done({ error: String(error) }));
	}, action);
	if ("error" in result) throw new Error(result.error);
	expect(result.sessionTracks).toEqual(result.tracks);
	return result;
}

async function prepareClips() {
	await prepareWindowsProject();
	await selectTimelineClip();
	const result = await browser.executeAsync<{ error?: string }, []>((done) => {
		void (async () => {
			const editor = (window as EditorWindow).__rimecutEditor;
			if (!editor) throw new Error("production editor missing");
			editor.command.isRippleEnabled = false;
			const main = editor.scenes.getActiveScene().tracks.main;
			const first = main.elements[0];
			if (!first || first.type !== "video")
				throw new Error("real imported video missing");
			const source = { trackId: main.id, elementId: first.id };
			const refs: ElementRef[] = [source];
			for (let i = 0; i < 3; i++) {
				const copies = await editor.timeline.duplicateElements({
					elements: [source],
				});
				if (copies.length !== 1)
					throw new Error("duplicate did not create exactly one clip");
				const copy = copies[0];
				await editor.timeline.moveElements({
					moves: [
						{
							sourceTrackId: copy.trackId,
							elementId: copy.elementId,
							targetTrackId: main.id,
							newStartTime: ((i + 1) * 120_000) as MediaTime,
						},
					],
				});
				refs.push({ trackId: main.id, elementId: copy.elementId });
			}
			const starts = [0, 60_000, 240_000, 360_000];
			await editor.timeline.updateElements({
				updates: refs.map((reference, index) => ({
					...reference,
					patch: {
						startTime: starts[index] as MediaTime,
						duration: 120_000 as MediaTime,
					},
				})),
			});
			const adapter = editor.scenes.getHeadlessAdapter();
			if (!adapter) throw new Error("real headless adapter missing");
			for (const [a, b] of [
				[0, 1],
				[2, 3],
			]) {
				const result = await adapter.executeTimelineEdit({
					kind: "timeline.set-transition",
					commandId: crypto.randomUUID(),
					expectedRevision: adapter.describeRevision(),
					sceneId: editor.scenes.getActiveScene().id,
					payload: {
						payloadVersion: 1,
						elementAId: refs[a].elementId,
						elementBId: refs[b].elementId,
						transition: {
							id: crypto.randomUUID(),
							type: "crossfade",
							duration: 12_000,
							params: {},
							enabled: true,
						},
					},
				});
				if (result.status !== "applied")
					throw new Error(
						`transition setup rejected: ${JSON.stringify(result)}`,
					);
			}
			editor.selection.setSelectedElements({ elements: refs.slice(0, 2) });
			await editor.save.flush();
			done({});
		})().catch((error) => done({ error: String(error) }));
	});
	if (result.error) throw new Error(result.error);
	return readState();
}

async function commandSince(
	start: number,
): Promise<Extract<TimelineEditCommand, { kind: "timeline.batch" }>> {
	await expectSettledWorkerEdit(start, "timeline.batch");
	const requests = (await readWorkerEdits())
		.slice(start)
		.filter(
			(entry) =>
				entry.direction === "request" && entry.method === "executeEdit",
		);
	expect(requests).toHaveLength(1);
	const payload = requests[0].payload;
	if (!payload || typeof payload !== "object" || !("command" in payload))
		throw new Error("Worker command missing");
	const command = parseTimelineEditCommand(payload.command);
	if (!command || command.kind !== "timeline.batch")
		throw new Error("Worker did not receive typed batch");
	return command;
}

async function keyboardDelete(before: State, ripple: boolean) {
	const start = (await readWorkerEdits()).length;
	await browser.keys("Delete");
	const command = await commandSince(start);
	expect(command.payload).toMatchObject({
		ripplePolicy: ripple ? "close" : "leave",
		pruneEmptyTracks: true,
	});
	expect(command.payload.operations).toHaveLength(before.selected.length);
	for (const reference of before.selected)
		expect(command.payload.operations).toContainEqual({
			kind: "timeline.delete",
			payload: {
				payloadVersion: 1,
				sourceTrackId: reference.trackId,
				elementId: reference.elementId,
				removeConnectedTransitions: true,
			},
		});
	const after = await readState();
	expect(after.selected).toEqual([]);
	expect(after.revision).toBe(before.revision + 1);
	return after;
}

async function historyAndReopen(
	before: State,
	after: State,
	screenshot: string,
) {
	const undone = await readState("undo");
	expect(undone.tracks).toEqual(before.tracks);
	expect(undone.selected).toEqual(before.selected);
	expect(undone.revision).toBe(after.revision + 1);
	const redone = await readState("redo");
	expect(redone.tracks).toEqual(after.tracks);
	expect(redone.selected).toEqual([]);
	expect(redone.revision).toBe(undone.revision + 1);
	if (process.env.RIMECUT_E2E_RESULTS)
		await browser.saveScreenshot(
			join(process.env.RIMECUT_E2E_RESULTS, screenshot),
		);
	await browser.refresh();
	await $('[data-testid="timeline-element"]').waitForDisplayed({
		timeout: 30_000,
	});
	expect((await readState()).tracks).toEqual(after.tracks);
}

describe("Native production delete", () => {
	for (const ripple of [false, true]) {
		it(`deletes overlapping selected clips with ripple ${ripple}, transition cleanup, history and reopen`, async () => {
			await prepareClips();
			// Explicit manager setup: no pointer/ripple-toolbar behavior is claimed here.
			await browser.execute((enabled) => {
				const editor = (window as EditorWindow).__rimecutEditor;
				if (!editor) throw new Error("production editor missing");
				editor.command.isRippleEnabled = enabled;
			}, ripple);
			const before = await readState();
			expect(before.tracks.main.elements).toHaveLength(4);
			expect(before.tracks.main.transitions).toHaveLength(2);
			await observeWorkerEdits();
			const after = await keyboardDelete(before, ripple);
			expect(after.tracks.main.elements).toEqual(
				before.tracks.main.elements.slice(2).map((element) => ({
					...element,
					startTime: element.startTime - (ripple ? 180_000 : 0),
				})),
			);
			expect(after.tracks.main.elements[0].startTime).toBe(
				ripple ? 60_000 : 240_000,
			);
			expect(after.tracks.main.transitions).toEqual(
				before.tracks.main.transitions?.slice(1),
			);
			await historyAndReopen(
				before,
				after,
				`native-delete-${ripple ? "close" : "leave"}.png`,
			);
		});
	}

	it("splits through one native batch then deletes the stable right identity through another", async () => {
		await prepareWindowsProject();
		await selectTimelineClip();
		await observeWorkerEdits();
		const original = await readState();
		const start = (await readWorkerEdits()).length;
		const split = await readState("split");
		const command = await commandSince(start);
		expect(command.payload.operations).toHaveLength(1);
		const operation = command.payload.operations[0];
		if (operation.kind !== "timeline.split")
			throw new Error("split leaf missing");
		expect(split.right).toHaveLength(1);
		expect(split.selected).toEqual(split.right);
		expect(operation.payload).toMatchObject({
			elementId: original.selected[0].elementId,
			sourceTrackId: original.selected[0].trackId,
			rightElementId: split.right[0].elementId,
			splitAtTime: 60_000,
		});
		expect(split.revision).toBe(original.revision + 1);
		const after = await keyboardDelete(split, false);
		expect(after.tracks.main.elements.map((element) => element.id)).toEqual([
			original.selected[0].elementId,
		]);
		await historyAndReopen(split, after, "native-split-delete.png");
	});
});
