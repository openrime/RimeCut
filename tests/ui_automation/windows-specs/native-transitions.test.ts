import { join } from "node:path";
import { parseTimelineEditCommand } from "@rimecut/api/headless";
import type { EditorCore } from "../../../apps/web/src/core";
import type { SceneTracks } from "../../../apps/web/src/lib/timeline";
import {
	commitNativeInput,
	setNativeInputDraft,
} from "../helpers/native-input";
import {
	FRAME_15,
	prepareWindowsProject,
	selectTimelineClip,
	TICKS_PER_SECOND,
} from "../helpers/windows-history";
import {
	expectSettledWorkerEdit,
	observeWorkerEdits,
	readWorkerEdits,
} from "../helpers/worker-observer";

type EditorWindow = Window & { __rimecutEditor?: EditorCore };
type State = { revision: number; tracks: SceneTracks; selected: unknown };
const TRANSITION_TYPE = "transition-circle-open";

async function state(): Promise<State> {
	const value = await browser.executeAsync<State | { failure: string }, []>(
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
					selected: editor.selection.getSelectedTransition(),
				});
			})().catch((error) => done({ failure: String(error) }));
		},
	);
	if ("failure" in value) throw new Error(value.failure);
	return value;
}

async function splitActualClipAt60k() {
	await prepareWindowsProject();
	await selectTimelineClip();
	const result = await browser.executeAsync<
		{ failure?: string },
		[typeof FRAME_15]
	>((splitTime, done) => {
		void (async () => {
			const editor = (window as EditorWindow).__rimecutEditor;
			if (!editor) throw new Error("production editor missing");
			const main = editor.scenes.getActiveScene().tracks.main;
			const clip = main.elements[0];
			if (!clip || clip.type !== "video")
				throw new Error("imported video missing");
			const refs = await editor.timeline.splitElements({
				elements: [{ trackId: main.id, elementId: clip.id }],
				splitTime,
				retainSide: "both",
			});
			if (refs.length !== 1)
				throw new Error("60k split did not produce two real clips");
			done({});
		})().catch((error) => done({ failure: String(error) }));
	}, FRAME_15);
	if (result.failure) throw new Error(result.failure);
	const value = await state();
	const clips = value.tracks.main.elements;
	if (
		clips.length !== 2 ||
		clips[0]?.duration !== FRAME_15 ||
		clips[1]?.duration !== FRAME_15
	)
		throw new Error("expected two actual 0.5-second clips after 60k split");
	const transitionsTab = await $('[data-testid="assets-tab-transitions"]');
	await transitionsTab.waitForDisplayed({ timeout: 30_000 });
	await transitionsTab.click();
	await $('[data-testid="desktop-assets-panel"]').waitForDisplayed({
		timeout: 30_000,
	});
	return value;
}

function transition(tracks: SceneTracks, id: string) {
	const found = tracks.main.transitions?.find((item) => item.id === id);
	if (!found) throw new Error(`transition ${id} missing`);
	return found;
}

async function typedCommandSince(start: number) {
	await expectSettledWorkerEdit(start, "timeline.edit-transition");
	const requests = (await readWorkerEdits())
		.slice(start)
		.filter((entry) => entry.direction === "request");
	if (requests.some((entry) => entry.method === "apply"))
		throw new Error("transition edit submitted coarse project command");
	const request = requests.find((entry) => entry.method === "executeEdit");
	if (
		!request?.payload ||
		typeof request.payload !== "object" ||
		!("command" in request.payload)
	)
		throw new Error("typed transition command missing");
	const command = parseTimelineEditCommand(request.payload.command);
	if (!command || command.kind !== "timeline.edit-transition")
		throw new Error("strict transition command parsing failed");
	return command;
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

async function selectTransitionProperties() {
	const indicator = await $('[data-testid="timeline-transition-indicator"]');
	await indicator.waitForDisplayed({ timeout: 30_000 });
	await indicator.click();
	await $('[data-testid="transition-duration-field"]').waitForDisplayed({
		timeout: 30_000,
	});
}

async function saveAndRefresh(expected: SceneTracks) {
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
	expect((await state()).tracks).toEqual(expected);
}

describe("Native production transitions", () => {
	it("applies a registered transition from assets, reports same-type unchanged without history, and persists the actual indicator", async () => {
		const before = await splitActualClipAt60k();
		await observeWorkerEdits();
		const asset = await $(
			`[data-testid="transition-asset-${TRANSITION_TYPE}"]`,
		);
		await asset.waitForDisplayed({ timeout: 30_000 });
		const start = (await readWorkerEdits()).length;
		await asset.click();
		await expectSettledWorkerEdit(start, "timeline.edit-transition");
		const requests = (await readWorkerEdits())
			.slice(start)
			.filter((entry) => entry.direction === "request");
		const applyRequest = requests.find(
			(entry) => entry.method === "executeEdit",
		);
		if (
			!applyRequest?.payload ||
			typeof applyRequest.payload !== "object" ||
			!("command" in applyRequest.payload)
		)
			throw new Error("asset transition wire missing");
		const command = parseTimelineEditCommand(applyRequest.payload.command);
		if (!command || command.kind !== "timeline.edit-transition")
			throw new Error("asset click did not send canonical transition edit");
		expect(command.payload).toMatchObject({
			payloadVersion: 1,
			action: "apply",
			type: TRANSITION_TYPE,
		});
		const applied = await state();
		expect(applied.revision).toBe(before.revision + 1);
		const added = applied.tracks.main.transitions?.[0];
		if (!added)
			throw new Error("asset click did not apply transition to actual clips");
		expect(added).toMatchObject({
			type: TRANSITION_TYPE,
			duration: TICKS_PER_SECOND,
			elementAId: before.tracks.main.elements[0]?.id,
			elementBId: before.tracks.main.elements[1]?.id,
		});
		await history(before, applied);
		const repeatBefore = await state();
		const repeatStart = (await readWorkerEdits()).length;
		await asset.click();
		await browser.waitUntil(
			async () =>
				(await readWorkerEdits())
					.slice(repeatStart)
					.some(
						(entry) =>
							entry.direction === "response" && entry.method === "executeEdit",
					),
			{ timeout: 30_000 },
		);
		const repeatTrace = (await readWorkerEdits()).slice(repeatStart);
		const repeatEdit = repeatTrace.find(
			(entry) =>
				entry.direction === "request" && entry.method === "executeEdit",
		);
		if (
			!repeatEdit?.payload ||
			typeof repeatEdit.payload !== "object" ||
			!("command" in repeatEdit.payload)
		)
			throw new Error("same-type apply request missing");
		const repeatCommand = parseTimelineEditCommand(repeatEdit.payload.command);
		if (!repeatCommand || repeatCommand.kind !== "timeline.edit-transition")
			throw new Error("same-type apply was not typed");
		const failedResponse = repeatTrace.find(
			(entry) =>
				entry.direction === "response" && entry.method === "executeEdit",
		);
		if (
			!failedResponse?.response ||
			typeof failedResponse.response !== "object" ||
			!("value" in failedResponse.response)
		)
			throw new Error("same-type rejection response missing");
		expect(failedResponse.response.value).toMatchObject({
			status: "failed",
			error: {
				code: "project-command-rejected",
				message: "transition type unchanged",
				detail: { reason: "payload-invalid" },
			},
		});
		expect(await state()).toEqual(repeatBefore);
		await saveAndRefresh(repeatBefore.tracks);
		const reopened = await state();
		expect(reopened.tracks.main.transitions?.[0]?.id).toBe(added.id);
		await selectTransitionProperties();
		const indicator = await $('[data-testid="timeline-transition-indicator"]');
		expect(await indicator.getAttribute("data-transition-id")).toBe(added.id);
		expect(await indicator.getAttribute("aria-label")).toBe(
			`Transition ${TRANSITION_TYPE}`,
		);
		if (process.env.RIMECUT_E2E_RESULTS)
			await browser.saveScreenshot(
				join(
					process.env.RIMECUT_E2E_RESULTS,
					"native-transition-asset-indicator.png",
				),
			);
	});

	it("commits actual type, duration and numeric parameter fields, clamps a real mouse resize in Rust, then removes by keyboard with history and reopen", async () => {
		await splitActualClipAt60k();
		await observeWorkerEdits();
		const asset = await $(
			`[data-testid="transition-asset-${TRANSITION_TYPE}"]`,
		);
		await asset.waitForDisplayed({ timeout: 30_000 });
		let start = (await readWorkerEdits()).length;
		await asset.click();
		await expectSettledWorkerEdit(start, "timeline.edit-transition");
		let current = await state();
		const id = current.tracks.main.transitions?.[0]?.id;
		if (!id) throw new Error("transition identity missing");
		await selectTransitionProperties();

		const typeBefore = current;
		const typeField = await $('button[aria-label="Transition type"]');
		await typeField.waitForDisplayed({ timeout: 30_000 });
		start = (await readWorkerEdits()).length;
		await typeField.click();
		const fade = await $("//*[@role='option' and normalize-space()='Fade']");
		await fade.waitForDisplayed({ timeout: 30_000 });
		await fade.click();
		expect(await typedCommandSince(start)).toMatchObject({
			payload: { action: "change-type", type: "transition-fade" },
		});
		current = await state();
		expect(transition(current.tracks, id)).toMatchObject({
			type: "transition-fade",
			params: {},
		});
		expect(current.revision).toBe(typeBefore.revision + 1);
		await history(typeBefore, current);

		await selectTransitionProperties();
		const restoreTypeBefore = await state();
		const restoredTypeField = await $('button[aria-label="Transition type"]');
		start = (await readWorkerEdits()).length;
		await restoredTypeField.click();
		const circleOpen = await $(
			"//*[@role='option' and normalize-space()='Circle Open']",
		);
		await circleOpen.waitForDisplayed({ timeout: 30_000 });
		await circleOpen.click();
		expect(await typedCommandSince(start)).toMatchObject({
			payload: { action: "change-type", type: TRANSITION_TYPE },
		});
		current = await state();
		expect(transition(current.tracks, id)).toMatchObject({
			type: TRANSITION_TYPE,
			params: { smoothness: 0.3 },
		});
		expect(current.revision).toBe(restoreTypeBefore.revision + 1);
		await history(restoreTypeBefore, current);

		const duration = await $('[data-testid="transition-duration-field"]');
		await duration.waitForDisplayed({ timeout: 30_000 });
		const durationBefore = await state();
		start = (await readWorkerEdits()).length;
		await setNativeInputDraft(duration, "0.2");
		expect(await state()).toEqual(durationBefore);
		await commitNativeInput(duration);
		expect(await typedCommandSince(start)).toMatchObject({
			payload: {
				action: "set-duration",
				duration: 24_000,
				policy: "properties",
			},
		});
		current = await state();
		expect(current.revision).toBe(durationBefore.revision + 1);
		expect(transition(current.tracks, id).duration).toBe(24_000);
		await history(durationBefore, current);

		await selectTransitionProperties();
		const smoothness = await $(
			'//label[normalize-space()="Smoothness"]/parent::div/following-sibling::div//input',
		);
		await smoothness.waitForDisplayed({ timeout: 30_000 });
		const paramsBefore = await state();
		start = (await readWorkerEdits()).length;
		await setNativeInputDraft(smoothness, "0.7");
		expect(await state()).toEqual(paramsBefore);
		await commitNativeInput(smoothness);
		expect(await typedCommandSince(start)).toMatchObject({
			payload: { action: "set-params", params: { smoothness: 0.7 } },
		});
		current = await state();
		expect(transition(current.tracks, id).params).toMatchObject({
			smoothness: 0.7,
		});
		expect(current.revision).toBe(paramsBefore.revision + 1);
		await history(paramsBefore, current);

		await selectTransitionProperties();
		const handle = await $('[data-testid="timeline-transition-resize-handle"]');
		await handle.waitForDisplayed({ timeout: 30_000 });
		const dragBefore = await state();
		start = (await readWorkerEdits()).length;
		const rect = await browser.execute((selector) => {
			const element = document.querySelector(selector);
			if (!element) throw new Error("transition resize handle missing");
			const box = element.getBoundingClientRect();
			return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
		}, '[data-testid="timeline-transition-resize-handle"]');
		await browser.execute((point) => {
			const handleElement = document.querySelector(
				'[data-testid="timeline-transition-resize-handle"]',
			);
			if (!handleElement) throw new Error("transition resize handle missing");
			handleElement.dispatchEvent(
				new MouseEvent("mousedown", {
					bubbles: true,
					cancelable: true,
					clientX: point.x,
					clientY: point.y,
					button: 0,
				}),
			);
		}, rect);
		expect(await state()).toEqual(dragBefore);
		await browser.execute(
			(point) =>
				window.dispatchEvent(
					new MouseEvent("mousemove", {
						bubbles: true,
						clientX: point.x - 100000,
						clientY: point.y,
						button: 0,
					}),
				),
			rect,
		);
		expect(await state()).toEqual(dragBefore);
		await browser.execute(() =>
			window.dispatchEvent(
				new MouseEvent("mouseup", { bubbles: true, button: 0 }),
			),
		);
		const dragCommand = await typedCommandSince(start);
		expect(dragCommand).toMatchObject({
			payload: { action: "set-duration", policy: "drag" },
		});
		if (
			dragCommand.kind !== "timeline.edit-transition" ||
			dragCommand.payload.action !== "set-duration"
		)
			throw new Error("drag command payload missing set-duration action");
		expect(dragCommand.payload.duration).toBeGreaterThan(FRAME_15);
		current = await state();
		expect(transition(current.tracks, id).duration).toBe(FRAME_15);
		expect(current.revision).toBe(dragBefore.revision + 1);
		await history(dragBefore, current);
		const atCap = await state();
		const cappedDragStart = (await readWorkerEdits()).length;
		await browser.execute((point) => {
			const handleElement = document.querySelector(
				'[data-testid="timeline-transition-resize-handle"]',
			);
			if (!handleElement) throw new Error("transition resize handle missing");
			handleElement.dispatchEvent(
				new MouseEvent("mousedown", {
					bubbles: true,
					cancelable: true,
					clientX: point.x,
					clientY: point.y,
					button: 0,
				}),
			);
		}, rect);
		expect(await state()).toEqual(atCap);
		await browser.execute(
			(point) =>
				window.dispatchEvent(
					new MouseEvent("mousemove", {
						bubbles: true,
						clientX: point.x - 100000,
						clientY: point.y,
						button: 0,
					}),
				),
			rect,
		);
		expect(await state()).toEqual(atCap);
		await browser.execute(() =>
			window.dispatchEvent(
				new MouseEvent("mouseup", { bubbles: true, button: 0 }),
			),
		);
		expect(await state()).toEqual(atCap);
		const cappedTrace = (await readWorkerEdits()).slice(cappedDragStart);
		expect(
			cappedTrace.filter(
				(entry) =>
					entry.direction === "request" && entry.method === "executeEdit",
			),
		).toHaveLength(0);
		expect(
			cappedTrace.filter(
				(entry) => entry.direction === "request" && entry.method === "apply",
			),
		).toHaveLength(0);

		const invalidBefore = await state();
		const invalid = await browser.executeAsync<
			{ status?: string; failure?: string },
			[string]
		>((transitionType, done) => {
			void (async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				if (!editor) throw new Error("production editor missing");
				const session = editor.getHeadlessSession();
				if (!session) throw new Error("production Session missing");
				const scene = editor.scenes.getActiveScene();
				const snapshot = await session.snapshot();
				const clips = scene.tracks.main.elements;
				if (clips.length !== 2 || !clips[0] || !clips[1])
					throw new Error("split clips missing");
				const result = await session.executeEdit({
					kind: "timeline.edit-transition",
					commandId: crypto.randomUUID(),
					expectedRevision: snapshot.revision.counter,
					sceneId: scene.id,
					payload: {
						payloadVersion: 1,
						action: "add",
						sourceTrackId: "missing-video-source-track",
						elementAId: clips[0].id,
						elementBId: clips[1].id,
						transitionId: crypto.randomUUID(),
						type: transitionType,
						params: { smoothness: 0.3 },
						duration: 12_000,
					},
				});
				done({ status: result.status });
			})().catch((error) => done({ failure: String(error) }));
		}, TRANSITION_TYPE);
		if (invalid.failure) throw new Error(invalid.failure);
		expect(invalid.status).toBe("failed");
		expect(await state()).toEqual(invalidBefore);

		await selectTransitionProperties();
		const removedBefore = await state();
		start = (await readWorkerEdits()).length;
		const remove = await $('[data-testid="remove-transition"]');
		await remove.waitForDisplayed({ timeout: 30_000 });
		await remove.click();
		expect(await typedCommandSince(start)).toMatchObject({
			payload: { action: "remove", target: { transitionId: id } },
		});
		const buttonRemoved = await state();
		expect(buttonRemoved.tracks.main.transitions ?? []).toEqual([]);
		expect(buttonRemoved.selected).toBeNull();
		expect(buttonRemoved.revision).toBe(removedBefore.revision + 1);
		await browser.keys(["Control", "z"]);
		await browser.waitUntil(
			async () => (await state()).revision > buttonRemoved.revision,
			{ timeout: 30_000 },
		);
		const buttonUndone = await state();
		expect(buttonUndone.tracks).toEqual(removedBefore.tracks);
		expect(transition(buttonUndone.tracks, id).id).toBe(id);
		await browser.keys(["Control", "Shift", "z"]);
		await browser.waitUntil(
			async () => (await state()).revision > buttonUndone.revision,
			{ timeout: 30_000 },
		);
		expect((await state()).tracks).toEqual(buttonRemoved.tracks);
		await browser.keys(["Control", "z"]);
		await browser.waitUntil(
			async () => (await state()).revision > buttonRemoved.revision + 1,
			{ timeout: 30_000 },
		);

		await selectTransitionProperties();
		const keyboardBefore = await state();
		start = (await readWorkerEdits()).length;
		await browser.keys("Delete");
		expect(await typedCommandSince(start)).toMatchObject({
			payload: { action: "remove", target: { transitionId: id } },
		});
		const removed = await state();
		expect(removed.tracks.main.transitions ?? []).toEqual([]);
		expect(removed.selected).toBeNull();
		expect(removed.revision).toBe(keyboardBefore.revision + 1);
		await history(keyboardBefore, removed);
		await saveAndRefresh(removed.tracks);
	});
});
