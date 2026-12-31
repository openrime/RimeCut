import { join } from "node:path";
import { parseTimelineEditCommand } from "@rimecut/api/headless";
import type { EditorCore } from "../../../apps/web/src/core";
import type { SceneTracks } from "../../../apps/web/src/lib/timeline";
import {
	commitNativeInput,
	setNativeInputDraft,
} from "../helpers/native-input";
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
	revision: number;
	tracks: SceneTracks;
	selection: unknown;
};

async function state(): Promise<State> {
	const result = await browser.executeAsync<State | { failure: string }, []>(
		(done) => {
			void (async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				if (!editor) throw new Error("production editor missing");
				const session = editor.getHeadlessSession();
				if (!session) throw new Error("production Session missing");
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
					throw new Error("Session tracks missing");
				if (JSON.stringify(stored.tracks) !== JSON.stringify(scene.tracks))
					throw new Error("UI tracks differ from Session tracks");
				done({
					revision: snapshot.revision.counter,
					tracks: scene.tracks,
					selection: editor.selection.getSelectedMaskPointSelection(),
				});
			})().catch((error) => done({ failure: String(error) }));
		},
	);
	if ("failure" in result) throw new Error(result.failure);
	return result;
}

function firstVideo(tracks: SceneTracks) {
	const clip = tracks.main.elements[0];
	if (!clip || clip.type !== "video")
		throw new Error("real imported video missing");
	return clip;
}

function firstMask(tracks: SceneTracks) {
	const mask = firstVideo(tracks).masks?.[0];
	if (!mask) throw new Error("mask missing");
	return mask;
}

async function selectMaskTab() {
	await selectTimelineClip();
	const tab = await $('[data-testid="properties-tab-masks"]');
	await tab.waitForDisplayed({ timeout: 30_000 });
	if ((await tab.getAttribute("aria-pressed")) !== "true") {
		await tab.click();
	}
}

async function typedCommandSince(
	start: number,
	kind: "timeline.batch" | "timeline.edit-mask",
) {
	await expectSettledWorkerEdit(start, kind);
	const requests = (await readWorkerEdits())
		.slice(start)
		.filter((entry) => entry.direction === "request");
	for (const request of requests) {
		if (request.method === "apply")
			throw new Error("mask edit submitted a coarse project command");
	}
	const request = requests.find((entry) => entry.method === "executeEdit");
	if (
		!request?.payload ||
		typeof request.payload !== "object" ||
		!("command" in request.payload)
	)
		throw new Error("mask edit wire missing typed command");
	const command = parseTimelineEditCommand(request.payload.command);
	if (!command) throw new Error("mask edit command failed strict parsing");
	return command;
}

function expectMaskBatch(command: unknown, action: string) {
	expect(command).toMatchObject({ kind: "timeline.batch" });
	if (!command || typeof command !== "object" || !("payload" in command))
		throw new Error("mask batch payload missing");
	const payload = command.payload;
	if (!payload || typeof payload !== "object" || !("operations" in payload))
		throw new Error("mask batch operations missing");
	const operations = payload.operations;
	if (!Array.isArray(operations) || operations.length !== 1)
		throw new Error("expected one mask operation");
	expect(operations[0]).toMatchObject({
		kind: "timeline.edit-mask",
		payload: { action },
	});
}

async function history(before: State, after: State) {
	await browser.keys(["Control", "z"]);
	await browser.waitUntil(
		async () => (await state()).revision > after.revision,
		{ timeout: 30_000 },
	);
	expect((await state()).tracks).toEqual(before.tracks);
	await browser.keys(["Control", "Shift", "z"]);
	await browser.waitUntil(
		async () => (await state()).revision > after.revision + 1,
		{ timeout: 30_000 },
	);
	expect((await state()).tracks).toEqual(after.tracks);
}

async function saveAndReopen(expected: SceneTracks) {
	const result = await browser.executeAsync<{ failure?: string }, []>(
		(done) => {
			void (async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				if (!editor) throw new Error("production editor missing");
				await editor.save.flush();
				done({});
			})().catch((error) => done({ failure: String(error) }));
		},
	);
	if (result.failure) throw new Error(result.failure);
	await browser.refresh();
	await $('[data-testid="timeline-element"]').waitForExist({ timeout: 30_000 });
	await browser.waitUntil(
		async () =>
			JSON.stringify((await state()).tracks) === JSON.stringify(expected),
		{ timeout: 30_000 },
	);
	if (process.env.RIMECUT_E2E_RESULTS) {
		const mask = firstVideo(expected).masks?.[0];
		await selectMaskTab();
		await browser.saveScreenshot(
			join(
				process.env.RIMECUT_E2E_RESULTS,
				`native-masks-${mask?.type ?? "removed"}-reopened.png`,
			),
		);
	}
}

async function dispatchFreeformCanvasPoint(
	fractionX: number,
	fractionY: number,
) {
	const found = await browser.execute(
		({
			fractionX: x,
			fractionY: y,
		}: {
			fractionX: number;
			fractionY: number;
		}) => {
			const candidates = [
				...document.querySelectorAll<HTMLElement>("div"),
			].filter((element) => {
				const style = getComputedStyle(element);
				const rect = element.getBoundingClientRect();
				return (
					style.cursor.includes("crosshair") &&
					style.pointerEvents === "auto" &&
					rect.width > 200 &&
					rect.height > 100
				);
			});
			const target = candidates.sort(
				(a, b) =>
					b.getBoundingClientRect().width * b.getBoundingClientRect().height -
					a.getBoundingClientRect().width * a.getBoundingClientRect().height,
			)[0];
			if (!target) return false;
			const rect = target.getBoundingClientRect();
			const event = new PointerEvent("pointerdown", {
				bubbles: true,
				button: 0,
				buttons: 1,
				isPrimary: true,
				pointerId: 41,
				clientX: rect.left + rect.width * x,
				clientY: rect.top + rect.height * y,
			});
			target.dispatchEvent(event);
			return true;
		},
		{ fractionX, fractionY },
	);
	if (!found) throw new Error("freeform canvas creation handler unavailable");
}

async function dispatchFreeformFirstAnchor() {
	const found = await browser.execute(() => {
		const target = [
			...document.querySelectorAll<HTMLButtonElement>("button"),
		].find(
			(button) =>
				button.classList.contains("absolute") &&
				button.querySelector("div.rounded-full") !== null,
		);
		if (!target) return false;
		target.dispatchEvent(
			new PointerEvent("pointerdown", {
				bubbles: true,
				button: 0,
				buttons: 1,
				isPrimary: true,
				pointerId: 42,
			}),
		);
		return true;
	});
	if (!found) throw new Error("freeform anchor close handler unavailable");
}

async function insertFreeformViaManager() {
	await browser.executeAsync<void, []>((done) => {
		void (async () => {
			const editor = (window as EditorWindow).__rimecutEditor;
			if (!editor) throw new Error("production editor missing");
			const scene = editor.scenes.getActiveScene();
			const clip = scene.tracks.main.elements[0];
			if (!clip || clip.type !== "video")
				throw new Error("real imported video missing");
			const mask = clip.masks?.[0];
			if (!mask) throw new Error("freeform mask missing");
			const localTime = Math.max(
				0,
				editor.playback.getCurrentTime() - clip.startTime,
			);
			await editor.timeline.insertFreeformMaskPoint({
				trackId: scene.tracks.main.id,
				elementId: clip.id,
				maskId: mask.id,
				segmentIndex: 0,
				canvasPoint: { x: 960, y: 540 },
				bounds: { cx: 960, cy: 540, width: 1920, height: 1080, rotation: 0 },
				localTime,
			});
			done();
		})().catch((error) => done(String(error)));
	});
}
describe("Native production masks", () => {
	it("previews a translated palette entry without Session mutation, commits numeric and stroke controls through typed mask batches, and reopens the exact mask list", async () => {
		await prepareWindowsProject();
		await selectMaskTab();
		await observeWorkerEdits();
		const beforeHover = await state();
		const hoverStart = (await readWorkerEdits()).length;
		const rectangle = await $("button=Rectangle");
		await rectangle.waitForDisplayed({ timeout: 30_000 });
		await rectangle.moveTo();
		expect(await state()).toEqual(beforeHover);
		expect(
			(await readWorkerEdits())
				.slice(hoverStart)
				.filter((entry) => entry.method === "executeEdit"),
		).toHaveLength(0);

		let start = (await readWorkerEdits()).length;
		await rectangle.click();
		const addedCommand = await typedCommandSince(start, "timeline.batch");
		expectMaskBatch(addedCommand, "replace-list");
		const added = await state();
		expect(added.revision).toBe(beforeHover.revision + 1);
		const rectangleMask = firstMask(added.tracks);
		expect(rectangleMask.type).toBe("rectangle");
		await history(beforeHover, added);

		const numericBefore = await state();
		const width = await $(
			'//label[normalize-space()="Width"]/parent::div/following-sibling::div//input',
		);
		await width.waitForDisplayed({ timeout: 30_000 });
		start = (await readWorkerEdits()).length;
		await setNativeInputDraft(width, "42");
		expect(await state()).toEqual(numericBefore);
		await commitNativeInput(width);
		const numericCommand = await typedCommandSince(start, "timeline.batch");
		expectMaskBatch(numericCommand, "params");
		const numericAfter = await state();
		const numericMask = firstMask(numericAfter.tracks);
		expect(numericMask.params).toMatchObject({ width: 0.42 });
		expect(numericAfter.revision).toBe(numericBefore.revision + 1);
		await history(numericBefore, numericAfter);

		const strokeBefore = await state();
		start = (await readWorkerEdits()).length;
		const strokeSelect = await $(
			'//label[normalize-space()="Stroke alignment"]/parent::div/following-sibling::button[@role="combobox"]',
		);
		await strokeSelect.waitForDisplayed({ timeout: 30_000 });
		await strokeSelect.click();
		const outside = await $(
			'//*[@role="option" and normalize-space()="Outside"]',
		);
		await outside.waitForDisplayed({ timeout: 30_000 });
		await outside.click();
		const strokeCommand = await typedCommandSince(start, "timeline.batch");
		expectMaskBatch(strokeCommand, "params");
		const strokeAfter = await state();
		expect(firstMask(strokeAfter.tracks).params).toMatchObject({
			strokeAlign: "outside",
		});
		expect(strokeAfter.revision).toBe(strokeBefore.revision + 1);
		await history(strokeBefore, strokeAfter);

		const invertedBefore = await state();
		start = (await readWorkerEdits()).length;
		await $('button[aria-label="Toggle Rectangle mask inversion"]').click();
		const invertedCommand = await typedCommandSince(
			start,
			"timeline.edit-mask",
		);
		expect(invertedCommand).toMatchObject({
			kind: "timeline.edit-mask",
			payload: { action: "set-inverted", inverted: true },
		});
		const invertedAfter = await state();
		expect(firstMask(invertedAfter.tracks).params.inverted).toBe(true);
		await history(invertedBefore, invertedAfter);

		const removedBefore = await state();
		start = (await readWorkerEdits()).length;
		await $('button[aria-label="Remove Rectangle mask"]').click();
		const removedCommand = await typedCommandSince(start, "timeline.edit-mask");
		expect(removedCommand).toMatchObject({
			kind: "timeline.edit-mask",
			payload: { action: "remove", maskId: rectangleMask.id },
		});
		const removed = await state();
		expect(firstVideo(removed.tracks).masks ?? []).toEqual([]);
		await history(removedBefore, removed);
		await saveAndReopen(removed.tracks);
	});

	it("creates and closes a freeform through its production pointer handlers, preserves an animated channel on insert, deletes the stable selected point through the keyboard route, and reopens with history intact", async () => {
		await prepareWindowsProject();
		await selectMaskTab();
		await observeWorkerEdits();
		let start = (await readWorkerEdits()).length;
		await $("button=Freeform").click();
		const createdCommand = await typedCommandSince(start, "timeline.batch");
		expectMaskBatch(createdCommand, "replace-list");
		let current = await state();
		const freeform = firstMask(current.tracks);
		expect(freeform.type).toBe("freeform");
		for (const [x, y] of [
			[0.32, 0.35],
			[0.68, 0.35],
			[0.5, 0.68],
		] as const) {
			start = (await readWorkerEdits()).length;
			await dispatchFreeformCanvasPoint(x, y);
			const appendCommand = await typedCommandSince(
				start,
				"timeline.edit-mask",
			);
			expect(appendCommand).toMatchObject({
				kind: "timeline.edit-mask",
				payload: {
					action: "append-point",
					maskId: freeform.id,
					localTime: expect.any(Number),
				},
			});
			current = await state();
		}
		const openMask = firstMask(current.tracks);
		if (openMask.type !== "freeform") throw new Error("freeform mask missing");
		expect(openMask.params.path.length).toBe(3);
		expect(new Set(openMask.params.path.map((point) => point.id)).size).toBe(3);

		const openBefore = current;
		start = (await readWorkerEdits()).length;
		await dispatchFreeformFirstAnchor();
		const closeCommand = await typedCommandSince(start, "timeline.edit-mask");
		expect(closeCommand).toMatchObject({
			kind: "timeline.edit-mask",
			payload: {
				action: "params",
				params: { closed: true },
				maskId: freeform.id,
			},
		});
		const closed = await state();
		expect(firstMask(closed.tracks)).toMatchObject({
			type: "freeform",
			params: { closed: true },
		});
		await history(openBefore, closed);

		const closedMask = firstMask(closed.tracks);
		const animatedPath = `masks.${closedMask.id}.params.centerX`;
		const keyframeValue =
			closedMask.type === "freeform" ? closedMask.params.centerX : 0;
		await browser.executeAsync<void, [string, number]>(
			(propertyPath, value, done) => {
				void (async () => {
					const editor = (window as EditorWindow).__rimecutEditor;
					if (!editor) throw new Error("production editor missing");
					const scene = editor.scenes.getActiveScene();
					const clip = scene.tracks.main.elements[0];
					if (!clip || clip.type !== "video")
						throw new Error("real imported video missing");
					await editor.timeline.upsertKeyframes({
						keyframes: [
							{
								trackId: scene.tracks.main.id,
								elementId: clip.id,
								propertyPath,
								time: 0,
								value,
							},
						],
					});
					done();
				})().catch((error) => done(String(error)));
			},
			animatedPath,
			keyframeValue,
		);
		const animated = await state();
		expect(
			Object.hasOwn(firstVideo(animated.tracks).animations ?? {}, animatedPath),
		).toBe(true);
		// Animation authoring is a legacy family; strict mask-wire tracing starts after setup.
		const insertedBefore = animated;
		start = (await readWorkerEdits()).length;
		await insertFreeformViaManager();
		const insertCommand = await typedCommandSince(start, "timeline.edit-mask");
		expect(insertCommand).toMatchObject({
			kind: "timeline.edit-mask",
			payload: {
				action: "insert-point",
				maskId: closedMask.id,
				segmentIndex: 0,
				canvasPoint: { x: 960, y: 540 },
				bounds: { cx: 960, cy: 540, width: 1920, height: 1080, rotation: 0 },
				localTime: expect.any(Number),
			},
		});
		const inserted = await state();
		const insertedMask = firstMask(inserted.tracks);
		if (insertedMask.type !== "freeform")
			throw new Error("inserted freeform mask missing");
		expect(insertedMask.params.path.length).toBe(4);
		const insertedIds = insertedMask.params.path.map((point) => point.id);
		const originalIds =
			closedMask.type === "freeform"
				? closedMask.params.path.map((point) => point.id)
				: [];
		const newIds = insertedIds.filter((id) => !originalIds.includes(id));
		expect(newIds).toHaveLength(1);
		expect(inserted.selection).toMatchObject({
			maskId: closedMask.id,
			pointIds: newIds,
		});
		expect(
			Object.hasOwn(firstVideo(inserted.tracks).animations ?? {}, animatedPath),
		).toBe(true);
		await history(insertedBefore, inserted);

		const deletedBefore = inserted;
		start = (await readWorkerEdits()).length;
		await browser.keys("Delete");
		const deleteCommand = await typedCommandSince(start, "timeline.edit-mask");
		expect(deleteCommand).toMatchObject({
			kind: "timeline.edit-mask",
			payload: {
				action: "delete-points",
				maskId: closedMask.id,
				elementId: firstVideo(inserted.tracks).id,
				sourceTrackId: inserted.tracks.main.id,
				pointIds: newIds,
			},
		});
		const deleted = await state();
		const deletedMask = firstMask(deleted.tracks);
		if (deletedMask.type !== "freeform")
			throw new Error("deleted freeform mask missing");
		expect(deletedMask.params.path.map((point) => point.id)).toEqual(
			originalIds,
		);
		expect(deletedMask.params.closed).toBe(true);
		expect(deleted.selection).toBeNull();
		await history(deletedBefore, deleted);
		await saveAndReopen(deleted.tracks);
	});
});
