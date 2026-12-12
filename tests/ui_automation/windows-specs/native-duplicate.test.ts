import { join } from "node:path";
import { expect } from "@wdio/globals";
import {
	parseTimelineEditCommand,
	type TimelineEditCommand,
} from "@rimecut/api/headless";
import type { EditorCore } from "../../../apps/web/src/core";
import type {
	ElementRef,
	SceneTracks,
	TimelineElement,
	TimelineTrack,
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
	rawTracks: unknown;
	selected: ElementRef[];
	revision: number;
	historyLength: number;
	redoLength: number;
};

type DuplicateCommand = Extract<
	TimelineEditCommand,
	{ kind: "timeline.duplicate" }
>;

function allTracks(tracks: SceneTracks): TimelineTrack[] {
	return [...tracks.overlay, tracks.main, ...tracks.audio];
}

function trackById(tracks: SceneTracks, id: string): TimelineTrack {
	const track = allTracks(tracks).find((candidate) => candidate.id === id);
	if (!track) throw new Error(`track ${id} missing`);
	return track;
}

function elementByRef(tracks: SceneTracks, ref: ElementRef): TimelineElement {
	const element = trackById(tracks, ref.trackId).elements.find(
		(candidate) => candidate.id === ref.elementId,
	);
	if (!element) throw new Error(`element ${ref.elementId} missing`);
	return element;
}

async function state(): Promise<State> {
	const value = await browser.executeAsync<State | { failure: string }, []>(
		(done) => {
			void (async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				const session = editor?.getHeadlessSession();
				if (!editor || !session)
					throw new Error("production editor Session unavailable");
				const scene = editor.scenes.getActiveScene();
				const snapshot = await session.snapshot();
				const payload = snapshot.scenes.find(
					(entry) => entry.sceneId === scene.id,
				)?.payload;
				const stored =
					payload && typeof payload === "object" && "scenePayload" in payload
						? payload.scenePayload
						: payload;
				if (!stored || typeof stored !== "object" || !("tracks" in stored))
					throw new Error("canonical Session tracks missing");
				done({
					tracks: scene.tracks,
					rawTracks: structuredClone(stored.tracks),
					selected: editor.selection.getSelectedElements(),
					revision: snapshot.revision.counter,
					historyLength: editor.command.getHistoryEntries().length,
					redoLength: editor.command.getRedoEntries().length,
				});
			})().catch((error) => done({ failure: String(error) }));
		},
	);
	if ("failure" in value) throw new Error(value.failure);
	expect(value.rawTracks).toEqual(value.tracks);
	return value;
}

async function duplicateSince(start: number): Promise<DuplicateCommand> {
	await expectSettledWorkerEdit(start, "timeline.duplicate");
	const requests = (await readWorkerEdits())
		.slice(start)
		.filter(
			(entry) =>
				entry.direction === "request" && entry.method === "executeEdit",
		);
	expect(requests).toHaveLength(1);
	const request = requests[0];
	if (
		!request?.payload ||
		typeof request.payload !== "object" ||
		!("command" in request.payload)
	)
		throw new Error("duplicate Worker request missing command");
	const command = parseTimelineEditCommand(request.payload.command);
	if (!command || command.kind !== "timeline.duplicate")
		throw new Error("Worker did not receive typed timeline.duplicate");
	return command;
}

function rawElement(rawTracks: unknown, reference: ElementRef): unknown {
	if (!rawTracks || typeof rawTracks !== "object")
		throw new Error("raw tracks missing");
	for (const group of Object.values(rawTracks)) {
		const tracks = Array.isArray(group) ? group : [group];
		for (const track of tracks) {
			if (!track || typeof track !== "object" || !("id" in track)) continue;
			if (track.id !== reference.trackId || !("elements" in track)) continue;
			if (!Array.isArray(track.elements))
				throw new Error("raw elements missing");
			const element = track.elements.find(
				(candidate) =>
					!!candidate &&
					typeof candidate === "object" &&
					"id" in candidate &&
					candidate.id === reference.elementId,
			);
			if (element) return element;
		}
	}
	throw new Error(`raw element ${reference.elementId} missing`);
}

/**
 * The duplicate contract permits only the top id/name and animation-key / movement
 * identities to change. This compares the raw canonical payload recursively and also
 * proves every remapped identity is fresh and consistently mapped.
 */
function expectRawDuplicate(source: unknown, copy: unknown): void {
	const animationIds = new Map<string, string>();
	const movementIds = new Map<string, string>();
	const compare = (
		expected: unknown,
		actual: unknown,
		path: string[],
	): void => {
		if (Array.isArray(expected) || Array.isArray(actual)) {
			if (!Array.isArray(expected) || !Array.isArray(actual))
				throw new Error(`array mismatch at ${path.join(".")}`);
			expect(actual).toHaveLength(expected.length);
			expected.forEach((entry, index) => {
				compare(entry, actual[index], [...path, String(index)]);
			});
			return;
		}
		if (
			expected &&
			actual &&
			typeof expected === "object" &&
			typeof actual === "object"
		) {
			const expectedRecord = expected as Record<string, unknown>;
			const actualRecord = actual as Record<string, unknown>;
			expect(Object.keys(actualRecord).sort()).toEqual(
				Object.keys(expectedRecord).sort(),
			);
			for (const key of Object.keys(expectedRecord)) {
				const next = [...path, key];
				const inKeyframe =
					path[0] === "animations" &&
					!path[1]?.startsWith("__") &&
					(path.length === 4 || path.length === 5) &&
					path.at(-2) === "keys" &&
					key === "id";
				const inMovement =
					path[0] === "movements" && path.length === 2 && key === "id";
				if (inKeyframe || inMovement) {
					const original = expectedRecord[key];
					const replacement = actualRecord[key];
					expect(typeof original).toBe("string");
					expect(typeof replacement).toBe("string");
					expect(replacement).not.toBe(original);
					const map = inKeyframe ? animationIds : movementIds;
					const identity = `${path[1]}\u0000${original}`;
					const prior = map.get(identity);
					if (prior) expect(replacement).toBe(prior);
					else map.set(identity, replacement as string);
					continue;
				}
				compare(expectedRecord[key], actualRecord[key], next);
			}
			return;
		}
		expect(actual).toEqual(expected);
	};
	if (
		!source ||
		!copy ||
		typeof source !== "object" ||
		typeof copy !== "object"
	)
		throw new Error("raw duplicate values must be objects");
	const sourceRecord = source as Record<string, unknown>;
	const copyRecord = copy as Record<string, unknown>;
	expect(typeof sourceRecord.id).toBe("string");
	expect(typeof copyRecord.id).toBe("string");
	expect(copyRecord.id).not.toBe(sourceRecord.id);
	expect(copyRecord.name).toBe(`${String(sourceRecord.name)} (copy)`);
	const expected = structuredClone(sourceRecord);
	expected.id = copyRecord.id;
	expected.name = copyRecord.name;
	compare(expected, copyRecord, []);
	expect(new Set(animationIds.values()).size).toBe(animationIds.size);
	expect(new Set(movementIds.values()).size).toBe(movementIds.size);
}

async function selectClipWithControl(index: number): Promise<void> {
	const clips = await $$('[data-testid="timeline-element"]').getElements();
	const clip = clips[index];
	if (!clip) throw new Error(`timeline clip ${index} missing`);
	const body = await clip.$("div.size-full.flex-col");
	await body.waitForExist({ timeout: 15_000 });
	// The timeline toggles modifier selection on mousedown and ignores modifier click.
	// Bridge standard mouse events to the actual clip body for this native driver.
	await browser.execute((element) => {
		for (const type of ["mousedown", "mouseup", "click"]) {
			element.dispatchEvent(
				new MouseEvent(type, {
					bubbles: true,
					cancelable: true,
					button: 0,
					buttons: type === "mousedown" ? 1 : 0,
					ctrlKey: true,
				}),
			);
		}
	}, body);
}

async function addTextSource(): Promise<ElementRef> {
	const result = await browser.executeAsync<
		{ reference?: ElementRef; failure?: string },
		[]
	>((done) => {
		void (async () => {
			const editor = (window as EditorWindow).__rimecutEditor;
			if (!editor) throw new Error("production editor missing");
			const trackId = await editor.timeline.addTrack({ type: "text" });
			await editor.timeline.insertElement({
				placement: { mode: "explicit", trackId },
				element: {
					type: "text",
					name: "Native duplicate text",
					startTime: 0 as MediaTime,
					duration: 120_000 as MediaTime,
					trimStart: 0 as MediaTime,
					trimEnd: 0 as MediaTime,
					params: { content: "Duplicate selection", opacity: 0.75 },
					effects: [],
					hidden: false,
					editable: true,
				},
			});
			const reference = editor.selection.getSelectedElements()[0];
			if (!reference || reference.trackId !== trackId)
				throw new Error("public text insertion did not select its new element");
			done({ reference });
		})().catch((error) => done({ failure: String(error) }));
	});
	if (result.failure || !result.reference)
		throw new Error(result.failure ?? "text source reference missing");
	return result.reference;
}

async function prepareRichVideoSource(reference: ElementRef): Promise<void> {
	const result = await browser.executeAsync<{ failure?: string }, [ElementRef]>(
		(source, done) => {
			void (async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				const session = editor?.getHeadlessSession();
				if (!editor || !session)
					throw new Error("production Session unavailable");
				const sceneId = editor.scenes.getActiveScene().id;
				const execute = async (command: Record<string, unknown>) => {
					const outcome = await session.executeEdit(command);
					if (outcome.status !== "applied")
						throw new Error(
							`source preparation rejected: ${JSON.stringify(outcome)}`,
						);
				};
				await execute({
					kind: "timeline.edit-animation",
					commandId: "native-duplicate-source-opacity",
					expectedRevision: session.describe().revision.counter,
					sceneId,
					payload: {
						payloadVersion: 1,
						sourceTrackId: source.trackId,
						elementId: source.elementId,
						action: "upsert",
						propertyPath: "opacity",
						descriptor: {
							version: 1,
							target: {
								kind: "element-param",
								elementType: "video",
								paramKey: "opacity",
							},
							codec: "scalar-number-v1",
							value: {
								type: "number",
								defaultValue: 1,
								step: 0.01,
								min: 0,
								max: 1,
							},
						},
						time: 0,
						value: 0.6,
						keyframeId: "native-duplicate-opacity",
					},
				});
				await execute({
					kind: "timeline.edit-retime",
					commandId: "native-duplicate-source-retime",
					expectedRevision: session.describe().revision.counter,
					sceneId,
					payload: {
						payloadVersion: 1,
						sourceTrackId: source.trackId,
						elementId: source.elementId,
						action: "upsert-point",
						time: 0,
						value: 1.25,
						keyframeId: "native-duplicate-retime",
						sourceTime: 0,
					},
				});
				await editor.timeline.toggleSourceAudioSeparation({
					trackId: source.trackId,
					elementId: source.elementId,
				});
				done({});
			})().catch((error) => done({ failure: String(error) }));
		},
		reference,
	);
	if (result.failure) throw new Error(result.failure);
}
async function undoRedo(before: State, after: State): Promise<void> {
	await browser.keys(["Control", "z"]);
	await browser.waitUntil(
		async () => (await state()).revision > after.revision,
		{
			timeout: 30_000,
		},
	);
	const undone = await state();
	expect(undone.tracks).toEqual(before.tracks);
	expect(undone.selected).toEqual(before.selected);
	expect(undone.historyLength).toBe(before.historyLength);
	await browser.keys(["Control", "Shift", "z"]);
	await browser.waitUntil(
		async () => (await state()).revision > undone.revision,
		{
			timeout: 30_000,
		},
	);
	const redone = await state();
	expect(redone.tracks).toEqual(after.tracks);
	expect(redone.selected).toEqual(after.selected);
	expect(redone.historyLength).toBe(after.historyLength);
}

async function reopen(expected: State): Promise<void> {
	const flushed = await browser.executeAsync<{ failure?: string }, []>(
		(done) => {
			void (async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				if (!editor) throw new Error("production editor missing");
				await editor.save.flush();
				done({});
			})().catch((error) => done({ failure: String(error) }));
		},
	);
	if (flushed.failure) throw new Error(flushed.failure);
	await browser.refresh();
	await $('[data-testid="timeline-element"]').waitForDisplayed({
		timeout: 30_000,
	});
	const reopened = await state();
	expect(reopened.tracks).toEqual(expected.tracks);
	expect(reopened.rawTracks).toEqual(expected.rawTracks);
	expect(reopened.selected).toEqual([]);
	expect(reopened.historyLength).toBe(0);
	expect(reopened.redoLength).toBe(0);
}

describe("Native production element duplicate", () => {
	it("duplicates the selected imported video through Ctrl+D with one native command, raw fidelity, history and persistence", async () => {
		await prepareWindowsProject();
		await selectTimelineClip();
		const initiallySelected = (await state()).selected[0];
		if (!initiallySelected) throw new Error("selected imported video missing");
		await prepareRichVideoSource(initiallySelected);
		await observeWorkerEdits();
		const before = await state();
		const source = before.selected[0];
		if (!source) throw new Error("prepared video selection missing");
		expect(elementByRef(before.tracks, source).type).toBe("video");
		const start = (await readWorkerEdits()).length;
		await browser.keys(["Control", "d"]);
		const command = await duplicateSince(start);
		const after = await state();
		expect(command.payload.tracks).toHaveLength(1);
		expect(command.payload.tracks[0]).toMatchObject({
			sourceTrackId: source.trackId,
			elements: [{ elementId: source.elementId }],
		});
		expect(after.revision).toBe(before.revision + 1);
		expect(after.historyLength).toBe(before.historyLength + 1);
		expect(after.tracks.main).toEqual(before.tracks.main);
		expect(after.tracks.overlay).toHaveLength(before.tracks.overlay.length + 1);
		const selectedCopy = after.selected[0];
		if (!selectedCopy || after.selected.length !== 1)
			throw new Error("duplicate must select exactly one copy");
		const copyTrack = trackById(after.tracks, selectedCopy.trackId);
		expect(copyTrack).toMatchObject({
			type: "video",
			hidden: false,
			muted: false,
		});
		expect(after.tracks.overlay[0]?.id).toBe(copyTrack.id);
		const original = elementByRef(before.tracks, source);
		const copy = elementByRef(after.tracks, selectedCopy);
		expect(copy.startTime).toBe(original.startTime);
		expect(copy.duration).toBe(original.duration);
		expect(copy.name).toBe(`${original.name} (copy)`);
		expectRawDuplicate(
			rawElement(before.rawTracks, source),
			rawElement(after.rawTracks, selectedCopy),
		);
		// Re-read identity through both typed and raw canonical views independently.
		expect(elementByRef(after.tracks, source)).toEqual(original);
		expect(rawElement(after.rawTracks, source)).toEqual(
			rawElement(before.rawTracks, source),
		);
		await undoRedo(before, after);
		if (process.env.RIMECUT_E2E_RESULTS)
			await browser.saveScreenshot(
				join(process.env.RIMECUT_E2E_RESULTS, "native-duplicate-keyboard.png"),
			);
		await reopen(after);
	});

	it("duplicates a control-selected video and text through the inspected toolbar action, then rejects a late missing source atomically", async () => {
		await prepareWindowsProject();
		const textSource = await addTextSource();
		const firstClip = await $('[data-testid="timeline-element"]');
		await firstClip.$("div.size-full.flex-col").click();
		await selectClipWithControl(1);
		await browser.waitUntil(async () => (await state()).selected.length === 2, {
			timeout: 15_000,
		});
		await observeWorkerEdits();
		const before = await state();
		const selectedBySource = [...before.selected].sort((a, b) =>
			a.trackId.localeCompare(b.trackId),
		);
		expect(selectedBySource).toContainEqual(textSource);
		const start = (await readWorkerEdits()).length;
		// ToolbarButton exposes action=duplicate-selected and the real accessible label.
		const duplicateButton = await $('[aria-label="Duplicate element"]');
		await duplicateButton.waitForEnabled({ timeout: 15_000 });
		await duplicateButton.click();
		const command = await duplicateSince(start);
		expect(command.payload.tracks).toHaveLength(2);
		const after = await state();
		expect(after.revision).toBe(before.revision + 1);
		expect(after.historyLength).toBe(before.historyLength + 1);
		expect(after.selected).toHaveLength(2);
		expect(new Set(after.selected.map((ref) => ref.trackId)).size).toBe(2);
		for (const source of before.selected) {
			const group = command.payload.tracks.find(
				(candidate) => candidate.sourceTrackId === source.trackId,
			);
			if (!group)
				throw new Error(`duplicate group for ${source.trackId} missing`);
			const copy = after.selected.find(
				(candidate) => candidate.trackId === group.newTrackId,
			);
			if (!copy)
				throw new Error(`selected copy for ${group.newTrackId} missing`);
			expect(copy.elementId).toBe(group.elements[0]?.newElementId);
			expect(trackById(after.tracks, copy.trackId).type).toBe(
				trackById(before.tracks, source.trackId).type,
			);
			expectRawDuplicate(
				rawElement(before.rawTracks, source),
				rawElement(after.rawTracks, copy),
			);
		}
		await undoRedo(before, after);

		const negativeBefore = await state();
		const rejected = await browser.executeAsync<{ rejection?: string }, []>(
			(done) => {
				void (async () => {
					const editor = (window as EditorWindow).__rimecutEditor;
					if (!editor) throw new Error("production editor missing");
					const original = editor.selection.getSelectedElements()[0];
					if (!original)
						throw new Error("copy selection missing before negative");
					await editor.timeline.duplicateElements({
						elements: [
							original,
							{ trackId: original.trackId, elementId: "missing-last-source" },
						],
					});
					done({});
				})().catch((error) => done({ rejection: String(error) }));
			},
		);
		expect(rejected.rejection).toMatch(/missing|source|duplicate/i);
		const negativeAfter = await state();
		expect(negativeAfter.tracks).toEqual(negativeBefore.tracks);
		expect(negativeAfter.rawTracks).toEqual(negativeBefore.rawTracks);
		expect(negativeAfter.selected).toEqual(negativeBefore.selected);
		expect(negativeAfter.historyLength).toBe(negativeBefore.historyLength);
		if (process.env.RIMECUT_E2E_RESULTS)
			await browser.saveScreenshot(
				join(process.env.RIMECUT_E2E_RESULTS, "native-duplicate-toolbar.png"),
			);
		await reopen(after);
	});
});
