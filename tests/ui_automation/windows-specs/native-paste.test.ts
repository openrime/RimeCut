import { join } from "node:path";
import { expect } from "@wdio/globals";
import {
	parseTimelineEditCommand,
	type TimelineEditCommand,
} from "@rimecut/api/headless";
import type { EditorCore } from "../../../apps/web/src/core";
import type {
	CreateTimelineElement,
	ElementRef,
	SceneTracks,
	TimelineElement,
	TimelineTrack,
} from "../../../apps/web/src/lib/timeline";
import type { ElementClipboardItem } from "../../../apps/web/src/lib/clipboard/types";
import type { MediaTime } from "../../../apps/web/src/lib/wasm";
import {
	prepareWindowsProject,
	seekTimecode,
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
type PasteCommand = Extract<TimelineEditCommand, { kind: "timeline.paste" }>;

function trackById(tracks: SceneTracks, id: string): TimelineTrack {
	const track = [...tracks.overlay, tracks.main, ...tracks.audio].find(
		(candidate) => candidate.id === id,
	);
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
	const result = await browser.executeAsync<State | { failure: string }, []>(
		(done) => {
			void (async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				const session = editor?.getHeadlessSession();
				if (!editor || !session)
					throw new Error("production Session unavailable");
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
	if ("failure" in result) throw new Error(result.failure);
	// The UI and persisted canonical payload must agree structurally; toEqual does
	// not depend on object key insertion order.
	expect(result.rawTracks).toEqual(result.tracks);
	return result;
}

function rawElement(
	rawTracks: unknown,
	reference: ElementRef,
): Record<string, unknown> {
	if (!rawTracks || typeof rawTracks !== "object")
		throw new Error("raw tracks missing");
	for (const group of Object.values(rawTracks)) {
		const tracks = Array.isArray(group) ? group : [group];
		for (const track of tracks) {
			if (!track || typeof track !== "object" || !("id" in track)) continue;
			if (track.id !== reference.trackId || !("elements" in track)) continue;
			const elements = track.elements;
			if (!Array.isArray(elements)) throw new Error("raw elements missing");
			const element = elements.find(
				(candidate) =>
					candidate &&
					typeof candidate === "object" &&
					"id" in candidate &&
					candidate.id === reference.elementId,
			);
			if (element && typeof element === "object")
				return element as Record<string, unknown>;
		}
	}
	throw new Error(`raw element ${reference.elementId} missing`);
}

function expectRawPaste(
	source: unknown,
	pasted: unknown,
	offset: number,
): void {
	if (
		!source ||
		!pasted ||
		typeof source !== "object" ||
		typeof pasted !== "object"
	)
		throw new Error("raw paste values must be objects");
	const sourceRecord = source as Record<string, unknown>;
	const pastedRecord = pasted as Record<string, unknown>;
	const animationIds = new Map<string, string>();
	const movementIds = new Map<string, string>();
	const expected = structuredClone(sourceRecord);
	const compare = (
		expectedValue: unknown,
		actualValue: unknown,
		path: string[],
	): void => {
		if (path.length === 1 && path[0] === "id") {
			expect(typeof actualValue).toBe("string");
			expect(actualValue).not.toBe(expectedValue);
			return;
		}
		const inAnimation =
			path[0] === "animations" &&
			!path[1]?.startsWith("__") &&
			path.at(-1) === "id" &&
			path.at(-3) === "keys" &&
			(path.length === 5 || path.length === 6);
		const inMovement =
			path[0] === "movements" && path.at(-1) === "id" && path.length === 3;
		if (inAnimation || inMovement) {
			expect(typeof expectedValue).toBe("string");
			expect(typeof actualValue).toBe("string");
			const original = String(expectedValue);
			const replacement = String(actualValue);
			expect(replacement).toMatch(/^paste-[a-f0-9]{64}$/);
			expect(replacement).not.toBe(original);
			const map = inAnimation ? animationIds : movementIds;
			const key = `${path[1]}\u0000${original}`;
			const prior = map.get(key);
			if (prior) expect(replacement).toBe(prior);
			else map.set(key, replacement);
			return;
		}
		if (path.length === 1 && path[0] === "startTime") {
			expect(actualValue).toBe(Number(expectedValue) + offset);
			return;
		}
		if (Array.isArray(expectedValue) || Array.isArray(actualValue)) {
			if (!Array.isArray(expectedValue) || !Array.isArray(actualValue))
				throw new Error(`array mismatch at ${path.join(".")}`);
			expect(actualValue).toHaveLength(expectedValue.length);
			expectedValue.forEach((value, index) => {
				compare(value, actualValue[index], [...path, String(index)]);
			});
			return;
		}
		if (
			expectedValue &&
			actualValue &&
			typeof expectedValue === "object" &&
			typeof actualValue === "object"
		) {
			const left = expectedValue as Record<string, unknown>;
			const right = actualValue as Record<string, unknown>;
			expect(Object.keys(right).sort()).toEqual(Object.keys(left).sort());
			for (const key of Object.keys(left))
				compare(left[key], right[key], [...path, key]);
			return;
		}
		expect(actualValue).toEqual(expectedValue);
	};
	compare(expected, pastedRecord, []);
}

async function pasteSince(start: number): Promise<PasteCommand> {
	await expectSettledWorkerEdit(start, "timeline.paste");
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
		throw new Error("paste Worker request missing command");
	const command = parseTimelineEditCommand(request.payload.command);
	if (!command || command.kind !== "timeline.paste")
		throw new Error("Worker did not receive typed timeline.paste");
	return command;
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
					name: "Paste text source",
					startTime: 0 as MediaTime,
					duration: 120_000 as MediaTime,
					trimStart: 0 as MediaTime,
					trimEnd: 0 as MediaTime,
					params: { content: "Paste selection", opacity: 0.8 },
					effects: [],
					hidden: false,
					editable: true,
				},
			});
			const reference = editor.selection.getSelectedElements()[0];
			if (!reference || reference.trackId !== trackId)
				throw new Error("text insertion did not select its element");
			done({ reference });
		})().catch((error) => done({ failure: String(error) }));
	});
	if (!result.reference)
		throw new Error(result.failure ?? "text source missing");
	return result.reference;
}

async function selectWithControl(index: number): Promise<void> {
	const clips = await $$('[data-testid="timeline-element"]').getElements();
	const clip = clips[index];
	if (!clip) throw new Error(`timeline clip ${index} missing`);
	const body = await clip.$("div.size-full.flex-col");
	await body.waitForExist({ timeout: 15_000 });
	// Selection is owned by mousedown; modifier click is intentionally ignored.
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

async function history(before: State, after: State): Promise<void> {
	await browser.keys(["Control", "z"]);
	await browser.waitUntil(
		async () => (await state()).revision > after.revision,
		{ timeout: 30_000 },
	);
	const undone = await state();
	expect(undone.tracks).toEqual(before.tracks);
	expect(undone.selected).toEqual(before.selected);
	expect(undone.historyLength).toBe(before.historyLength);
	await browser.keys(["Control", "Shift", "z"]);
	await browser.waitUntil(
		async () => (await state()).revision > undone.revision,
		{ timeout: 30_000 },
	);
	const redone = await state();
	expect(redone.tracks).toEqual(after.tracks);
	expect(redone.selected).toEqual(after.selected);
	expect(redone.historyLength).toBe(after.historyLength);
}

async function reopen(expected: State): Promise<void> {
	await browser.executeAsync<{ failure?: string }, []>((done) => {
		void (async () => {
			const editor = (window as EditorWindow).__rimecutEditor;
			if (!editor) throw new Error("production editor missing");
			await editor.save.flush();
			done({});
		})().catch((error) => done({ failure: String(error) }));
	});
	await browser.refresh();
	await $('[data-testid="timeline-element"]').waitForExist({ timeout: 30_000 });
	const reopened = await state();
	expect(reopened.tracks).toEqual(expected.tracks);
	expect(reopened.rawTracks).toEqual(expected.rawTracks);
	expect(reopened.selected).toEqual([]);
	expect(reopened.historyLength).toBe(0);
	expect(reopened.redoLength).toBe(0);
}

describe("Native production element paste", () => {
	it("pastes a captured video through Ctrl+C/Ctrl+V with immutable raw data, stable history, fresh repeat IDs and persistence", async () => {
		await prepareWindowsProject();
		await observeWorkerEdits();
		await selectTimelineClip();
		await seekTimecode("00:00:00:15");
		const copiedAt = 120_000;
		const sourceBeforeCopy = await state();
		const source = sourceBeforeCopy.selected[0];
		if (!source) throw new Error("video source selection missing");
		const sourceElement = elementByRef(sourceBeforeCopy.tracks, source);
		const sourceRaw = rawElement(sourceBeforeCopy.rawTracks, source);
		const oldParams = structuredClone(sourceElement.params);
		await browser.keys(["Control", "c"]);
		// Mutate the original after copy through the public typed API. Paste must
		// retain the immutable snapshot captured by Ctrl+C.
		await browser.executeAsync<
			{ failure?: string },
			[ElementRef, Record<string, unknown>]
		>(
			(ref, params, done) => {
				void (async () => {
					const editor = (window as EditorWindow).__rimecutEditor;
					if (!editor) throw new Error("production editor missing");
					await editor.timeline.updateElements({
						updates: [
							{
								trackId: ref.trackId,
								elementId: ref.elementId,
								patch: { params },
							},
						],
					});
					done({});
				})().catch((error) => done({ failure: String(error) }));
			},
			source,
			{ ...oldParams, opacity: 0.17 },
		);
		await seekTimecode("00:00:01:00");
		const before = await state();
		const sourceAfterMutation = rawElement(before.rawTracks, source);
		const start = (await readWorkerEdits()).length;
		await browser.keys(["Control", "v"]);
		const command = await pasteSince(start);
		const after = await state();
		expect(after.revision).toBe(before.revision + 1);
		expect(after.historyLength).toBe(before.historyLength + 1);
		expect(command.payload.tracks).toHaveLength(1);
		expect(command.payload.time).toBe(120_000);
		const pastedRef = after.selected[0];
		if (!pastedRef || after.selected.length !== 1)
			throw new Error("paste must select exactly one element");
		const pasted = elementByRef(after.tracks, pastedRef);
		expect(pasted.startTime).toBe(copiedAt);
		expect(pasted.name).toBe(sourceElement.name);
		expect(pasted.params).toEqual(oldParams);
		expect(elementByRef(after.tracks, source).params).toEqual({
			...oldParams,
			opacity: 0.17,
		});
		expectRawPaste(sourceRaw, rawElement(after.rawTracks, pastedRef), copiedAt);
		expect(rawElement(after.rawTracks, source)).toEqual(sourceAfterMutation);
		await history(before, after);
		const repeatStart = (await readWorkerEdits()).length;
		await browser.keys(["Control", "v"]);
		await pasteSince(repeatStart);
		const repeated = await state();
		const repeatedRef = repeated.selected[0];
		if (!repeatedRef) throw new Error("repeat paste selection missing");
		expect(repeatedRef.elementId).not.toBe(pastedRef.elementId);
		expect(repeated.tracks).not.toEqual(after.tracks);
		if (process.env.RIMECUT_E2E_RESULTS)
			await browser.saveScreenshot(
				join(process.env.RIMECUT_E2E_RESULTS, "native-paste-video.png"),
			);
		await reopen(repeated);
	});

	it("pastes a control-mousedown multitrack selection through the real clipboard and reuses canonical track types", async () => {
		await prepareWindowsProject();
		await observeWorkerEdits();
		const textSource = await addTextSource();
		const first = await $('[data-testid="timeline-element"]');
		await first.$("div.size-full.flex-col").click();
		await selectWithControl(1);
		await browser.waitUntil(async () => (await state()).selected.length === 2, {
			timeout: 15_000,
		});
		await seekTimecode("00:00:00:15");
		const before = await state();
		expect(before.selected).toContainEqual(textSource);
		await browser.keys(["Control", "c"]);
		await seekTimecode("00:00:01:00");
		const pasteBefore = await state();
		const start = (await readWorkerEdits()).length;
		await browser.keys(["Control", "v"]);
		const command = await pasteSince(start);
		const after = await state();
		expect(command.payload.tracks).toHaveLength(2);
		expect(after.revision).toBe(pasteBefore.revision + 1);
		expect(after.historyLength).toBe(pasteBefore.historyLength + 1);
		expect(after.selected).toHaveLength(2);
		for (const ref of before.selected) {
			const sourceElement = elementByRef(before.tracks, ref);
			const pastedRef = after.selected.find(
				(candidate) =>
					elementByRef(after.tracks, candidate).type === sourceElement.type,
			);
			if (!pastedRef) throw new Error(`pasted ${sourceElement.type} missing`);
			expect(elementByRef(after.tracks, pastedRef).startTime).toBe(
				sourceElement.startTime + 120_000,
			);
			expect(elementByRef(after.tracks, pastedRef).name).toBe(
				sourceElement.name,
			);
			expect(trackById(after.tracks, pastedRef.trackId).type).toBe(
				trackById(before.tracks, ref.trackId).type,
			);
			expectRawPaste(
				rawElement(before.rawTracks, ref),
				rawElement(after.rawTracks, pastedRef),
				120_000,
			);
		}
		await history(pasteBefore, after);
		if (process.env.RIMECUT_E2E_RESULTS)
			await browser.saveScreenshot(
				join(process.env.RIMECUT_E2E_RESULTS, "native-paste-multitrack.png"),
			);
	});

	it("rejects a late missing-media snapshot atomically through one public paste intent", async () => {
		await prepareWindowsProject();
		await selectTimelineClip();
		await observeWorkerEdits();
		const before = await state();
		const source = before.selected[0];
		if (!source) throw new Error("source selection missing");
		const sourceElement = elementByRef(before.tracks, source);
		const { id: _id, ...withoutId } = structuredClone(
			sourceElement,
		) as TimelineElement;
		const invalid = {
			...withoutId,
			mediaId: "missing-late-media",
		} as CreateTimelineElement;
		const item: ElementClipboardItem = {
			trackId: source.trackId,
			trackType: trackById(before.tracks, source.trackId).type,
			element: withoutId as CreateTimelineElement,
		};
		const invalidItem: ElementClipboardItem = { ...item, element: invalid };
		const start = (await readWorkerEdits()).length;
		const outcome = await browser.executeAsync<
			{ rejection?: string },
			[ElementClipboardItem[]]
		>(
			(items, done) => {
				void (async () => {
					const editor = (window as EditorWindow).__rimecutEditor;
					if (!editor) throw new Error("production editor missing");
					await editor.timeline.pasteElements({
						time: 120_000 as MediaTime,
						items,
					});
					done({});
				})().catch((error) => done({ rejection: String(error) }));
			},
			[item, invalidItem],
		);
		expect(outcome.rejection).toMatch(/media|missing|resource/i);
		await browser.waitUntil(
			async () =>
				(await readWorkerEdits())
					.slice(start)
					.some(
						(entry) =>
							entry.direction === "response" && entry.method === "executeEdit",
					),
			{ timeout: 30_000 },
		);
		const after = await state();
		expect(after.tracks).toEqual(before.tracks);
		expect(after.rawTracks).toEqual(before.rawTracks);
		expect(after.selected).toEqual(before.selected);
		expect(after.revision).toBe(before.revision);
		expect(after.historyLength).toBe(before.historyLength);
		expect(after.redoLength).toBe(before.redoLength);
	});
});
