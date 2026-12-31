import { parseTimelineEditCommand } from "@rimecut/api/headless";
import { join } from "node:path";
import type { EditorCore } from "../../../apps/web/src/core";
import type { SceneTracks } from "../../../apps/web/src/lib/timeline";
import type { SelectedKeyframeRef } from "../../../apps/web/src/lib/animation/types";
import {
	commitNativeInput,
	setNativeInputDraft,
} from "../helpers/native-input";
import {
	FRAME_15,
	prepareWindowsProject,
	seekTimecode,
	selectTimelineClip,
	TICKS_PER_SECOND,
} from "../helpers/windows-history";
import {
	observeWorkerEdits,
	readWorkerEdits,
} from "../helpers/worker-observer";

type EditorWindow = Window & { __rimecutEditor?: EditorCore };
type State = {
	revision: number;
	tracks: SceneTracks;
	durationMicroseconds: number;
	selectedKeyframes: SelectedKeyframeRef[];
};

// The bridge only observes authoritative state. All authoring below uses DOM controls.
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
					durationMicroseconds: snapshot.timeline.durationMicroseconds,
					selectedKeyframes: editor.selection.getSelectedKeyframes(),
				});
			})().catch((error) => done({ failure: String(error) }));
		},
	);
	if ("failure" in result) throw new Error(result.failure);
	return result;
}

function video(tracks: SceneTracks) {
	const clip = tracks.main.elements[0];
	if (!clip || clip.type !== "video")
		throw new Error("real imported video missing");
	return clip;
}

function opacityKeys(value: State) {
	const channel = video(value.tracks).animations?.opacity;
	if (!channel || !("keys" in channel) || !Array.isArray(channel.keys))
		throw new Error("scalar opacity channel missing");
	return channel.keys;
}

function speedPoints(value: State) {
	const retime = video(value.tracks).retime;
	if (!retime || retime.mode !== "curve")
		throw new Error("source-anchored speed curve missing");
	return retime.points;
}

function expectDuration(value: State) {
	const end = Math.max(
		0,
		...value.tracks.main.elements.map((clip) => clip.startTime + clip.duration),
	);
	expect(value.durationMicroseconds).toBe(
		Math.round((end * 1_000_000) / TICKS_PER_SECOND),
	);
}

async function traceStart() {
	return (await readWorkerEdits()).length;
}

async function settled(start: number, kinds: string[]) {
	await browser.waitUntil(
		async () =>
			(await readWorkerEdits())
				.slice(start)
				.some(
					(entry) =>
						entry.direction === "response" && entry.method === "executeEdit",
				),
		{
			timeout: 30_000,
			timeoutMsg: `no native executeEdit response for ${kinds.join(",")}`,
		},
	);
	const trace = (await readWorkerEdits()).slice(start);
	const requests = trace.filter((entry) => entry.direction === "request");
	// Autosave may upsert the scene after a preview. Only the legacy timeline route is forbidden.
	for (const request of requests.filter((entry) => entry.method === "apply")) {
		const payload = request.payload;
		if (!payload || typeof payload !== "object" || !("command" in payload))
			throw new Error("apply command missing");
		const command = payload.command;
		if (!command || typeof command !== "object" || !("kind" in command))
			throw new Error("apply command kind missing");
		expect(command.kind).not.toBe("project.commit-timeline");
	}
	const edits = requests.filter((entry) => entry.method === "executeEdit");
	expect(edits).toHaveLength(1);
	const request = edits[0];
	if (!request) throw new Error("native edit missing");
	const payload = request.payload;
	if (!payload || typeof payload !== "object" || !("command" in payload))
		throw new Error("typed command missing");
	const command = parseTimelineEditCommand(payload.command);
	if (!command) throw new Error("strict animation command parsing failed");
	const operations =
		command.kind === "timeline.batch" ? command.payload.operations : [command];
	for (const kind of kinds)
		expect(operations.some((operation) => operation.kind === kind)).toBe(true);
	const response = trace.find(
		(entry) =>
			entry.direction === "response" &&
			entry.worker === request.worker &&
			entry.id === request.id,
	)?.response;
	if (
		!response ||
		typeof response !== "object" ||
		!("ok" in response) ||
		!("value" in response)
	)
		throw new Error("native edit outcome missing");
	expect(response.ok).toBe(true);
	expect(response.value).toMatchObject({ status: "applied" });
	return operations;
}

async function tab(name: "blending" | "speed") {
	await selectTimelineClip();
	const control = await $(`[data-testid="properties-tab-${name}"]`);
	await control.waitForDisplayed({ timeout: 30_000 });
	if ((await control.getAttribute("aria-pressed")) !== "true") {
		await control.click();
	}
}

async function numeric(label: "Opacity" | "Speed") {
	const input = await $(
		`//label[normalize-space()="${label}"]/parent::div/following-sibling::div//input`,
	);
	await input.waitForDisplayed({ timeout: 30_000 });
	return input;
}

async function toggle(label: "opacity" | "Speed") {
	const control = await $(`button[title="Toggle ${label} keyframe"]`);
	await control.waitForDisplayed({ timeout: 30_000 });
	const before = await state();
	const start = await traceStart();
	await control.click();
	await settled(start, [
		label === "opacity" ? "timeline.edit-animation" : "timeline.edit-retime",
	]);
	const after = await state();
	expect(after.revision).toBe(before.revision + 1);
	expectDuration(after);
	return after;
}

async function draftNumber(label: "Opacity" | "Speed", value: string) {
	const input = await numeric(label);
	await setNativeInputDraft(input, value);
	return input;
}

async function setNumber(label: "Opacity" | "Speed", value: string) {
	const before = await state();
	const start = await traceStart();
	const input = await draftNumber(label, value);
	const previewed = await state();
	expect(previewed.revision).toBe(before.revision);
	expect(previewed.tracks).toEqual(before.tracks);
	await commitNativeInput(input);
	const operations = await settled(start, [
		label === "Opacity" ? "timeline.edit-animation" : "timeline.edit-retime",
	]);
	const after = await state();
	expect(after.revision).toBe(before.revision + 1);
	expectDuration(after);
	return { before, after, operations };
}

async function history(before: State, after: State) {
	await browser.keys(["Control", "z"]);
	await browser.waitUntil(
		async () => (await state()).revision > after.revision,
		{ timeout: 30_000 },
	);
	const undone = await state();
	expect(undone.tracks).toEqual(before.tracks);
	expect(undone.selectedKeyframes).toEqual(before.selectedKeyframes);
	expect(undone.durationMicroseconds).toBe(before.durationMicroseconds);
	await browser.keys(["Control", "Shift", "z"]);
	await browser.waitUntil(
		async () => (await state()).revision > undone.revision,
		{ timeout: 30_000 },
	);
	const redone = await state();
	expect(redone.tracks).toEqual(after.tracks);
	expect(redone.selectedKeyframes).toEqual(after.selectedKeyframes);
	expect(redone.durationMicroseconds).toBe(after.durationMicroseconds);
}

async function reopen(expected: State) {
	// Existing native suites use save.flush only as a persistence barrier, never as authoring authority.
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
			JSON.stringify((await state()).tracks) ===
			JSON.stringify(expected.tracks),
		{ timeout: 30_000 },
	);
	expect((await state()).durationMicroseconds).toBe(
		expected.durationMicroseconds,
	);
}

async function selectIndicator(index: number) {
	const indicators = await $$(
		'button[aria-label="Select keyframe"]',
	).getElements();
	const indicator = indicators[index];
	if (!indicator) throw new Error(`keyframe indicator ${index} missing`);
	await indicator.click();
	return indicator;
}

async function setup() {
	await prepareWindowsProject();
	await observeWorkerEdits();
	await tab("blending");
}

describe("Native production animation", () => {
	it("previews opacity without Session mutation and settles its stable key at the captured playhead", async () => {
		await setup();
		await seekTimecode("00:00:00:15");
		await toggle("opacity");
		const before = await state();
		const id = opacityKeys(before)[0]?.id;
		const start = await traceStart();
		const input = await draftNumber("Opacity", "0.35");
		expect(await state()).toEqual(before);
		expect(
			(await readWorkerEdits())
				.slice(start)
				.filter((entry) => entry.method === "executeEdit"),
		).toHaveLength(0);
		await browser.execute((element) => {
			element.blur();
			element.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
		}, input);
		const operations = await settled(start, ["timeline.edit-animation"]);
		expect(operations).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "timeline.edit-animation",
					payload: expect.objectContaining({
						action: "property-value",
						capturedTime: FRAME_15,
						value: 0.35,
					}),
				}),
			]),
		);
		const after = await state();
		expect(after.revision).toBe(before.revision + 1);
		expect(opacityKeys(after)).toEqual([
			expect.objectContaining({ id, time: FRAME_15, value: 0.35 }),
		]);
		expectDuration(after);
		await history(before, after);
		await reopen(after);
		await browser.saveScreenshot(
			join(
				process.env.RIMECUT_E2E_RESULTS ?? "e2e-results",
				"native-animation-opacity-reopened.png",
			),
		);
	});

	it("deletes the selected opacity key with WYSIWYG base persistence and restores exact tracks and IDs through history and save", async () => {
		await setup();
		await seekTimecode("00:00:00:15");
		await toggle("opacity");
		await setNumber("Opacity", "0.4");
		await selectIndicator(0);
		const before = await state();
		const id = opacityKeys(before)[0]?.id;
		expect(before.selectedKeyframes).toEqual([
			expect.objectContaining({ keyframeId: id, propertyPath: "opacity" }),
		]);
		const start = await traceStart();
		await browser.keys("Delete");
		const operations = await settled(start, ["timeline.edit-animation"]);
		expect(operations).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					payload: expect.objectContaining({
						action: "remove-keys",
						keyframeIds: [id],
					}),
				}),
			]),
		);
		const after = await state();
		expect(after.revision).toBe(before.revision + 1);
		expect(video(after.tracks).animations?.opacity).toBeUndefined();
		expect(video(after.tracks).params.opacity).toBeCloseTo(0.4, 8);
		expect(after.selectedKeyframes).toEqual([]);
		expectDuration(after);
		await history(before, after);
		// Undo once more to persist the original key identity, not just the empty channel.
		const revision = (await state()).revision;
		await browser.keys(["Control", "z"]);
		await browser.waitUntil(async () => (await state()).revision > revision, {
			timeout: 30_000,
		});
		expect((await state()).tracks).toEqual(before.tracks);
		await reopen(await state());
		expect(opacityKeys(await state())[0]?.id).toBe(id);
	});

	it("settles speed number, slider and pitch gestures as single native histories with source anchors and atomic duration metadata", async () => {
		await setup();
		await tab("speed");
		const constant = await setNumber("Speed", "2");
		expect(video(constant.after.tracks).duration).toBe(
			video(constant.before.tracks).duration / 2,
		);
		await history(constant.before, constant.after);
		await seekTimecode("00:00:00:03");
		await toggle("Speed");
		const keyed = await setNumber("Speed", "1.5");
		const key = speedPoints(keyed.after).find((point) => point.rate === 1.5);
		if (!key) throw new Error("numeric speed point missing");
		expect(key.sourceTime).toBeGreaterThan(0);
		await history(keyed.before, keyed.after);
		// A separate gesture after seeking must anchor to the new source, not the previous preview.
		await seekTimecode("00:00:00:06");
		const beforeSlider = await state();
		expect(speedPoints(beforeSlider).every((point) => point.rate === 1.5)).toBe(
			true,
		);
		const sourceTime = video(beforeSlider.tracks).trimStart + 36_000;
		const slider = await $('[aria-label="Speed"] [role="slider"]');
		await slider.waitForDisplayed({ timeout: 30_000 });
		await browser.execute((control) => control.focus(), slider);
		const sliderBefore = await state();
		const start = await traceStart();
		await browser.keys("ArrowRight");
		await settled(start, ["timeline.edit-retime"]);
		const sliderAfter = await state();
		expect(sliderAfter.revision).toBe(sliderBefore.revision + 1);
		expect(
			speedPoints(sliderAfter).some(
				(point) => Math.abs(point.sourceTime - sourceTime) <= 1,
			),
		).toBe(true);
		expectDuration(sliderAfter);
		await history(sliderBefore, sliderAfter);
		const beforePitch = await state();
		const pitchStart = await traceStart();
		const pitch = await $('[role="switch"][aria-label="Preserve pitch"]');
		await pitch.waitForDisplayed({ timeout: 30_000 });
		await pitch.click();
		await settled(pitchStart, ["timeline.edit-retime"]);
		const pitched = await state();
		expect(pitched.revision).toBe(beforePitch.revision + 1);
		expect(video(pitched.tracks).retime?.maintainPitch).toBe(true);
		expect(video(pitched.tracks).duration).toBe(
			video(beforePitch.tracks).duration,
		);
		expectDuration(pitched);
		await history(beforePitch, pitched);
		await reopen(pitched);
		await browser.saveScreenshot(
			join(
				process.env.RIMECUT_E2E_RESULTS ?? "e2e-results",
				"native-animation-speed-reopened.png",
			),
		);
	});

	it("edits a source-mapped speed segment with a graph preset and pastes mixed opacity/speed keys with stable native identities", async () => {
		await setup();
		await seekTimecode("00:00:00:03");
		await tab("speed");
		await toggle("Speed");
		await seekTimecode("00:00:00:15");
		await setNumber("Speed", "2");
		await selectIndicator(0);
		const beforeGraph = await state();
		await $('[aria-label="Open graph editor"]').click();
		const smooth = await $("//button[.//span[normalize-space()='Smooth']]");
		await smooth.waitForDisplayed({ timeout: 30_000 });
		const graphStart = await traceStart();
		await smooth.click();
		await settled(graphStart, ["timeline.edit-retime"]);
		await browser.keys("Escape");
		const curved = await state();
		expect(curved.revision).toBe(beforeGraph.revision + 1);
		expect(
			speedPoints(curved).map((point) => ({
				id: point.id,
				sourceTime: point.sourceTime,
			})),
		).toEqual(
			speedPoints(beforeGraph).map((point) => ({
				id: point.id,
				sourceTime: point.sourceTime,
			})),
		);
		expect(curved.tracks).not.toEqual(beforeGraph.tracks);
		expectDuration(curved);
		await history(beforeGraph, curved);
		await tab("blending");
		await seekTimecode("00:00:00:03");
		await toggle("opacity");
		await setNumber("Opacity", "0.3");
		// The collapsed indicator selects both channels at this clip time.
		await selectIndicator(0);
		const copied = await state();
		expect(
			copied.selectedKeyframes.map((ref) => ref.propertyPath).sort(),
		).toEqual(["opacity", "retime.speed"]);
		await browser.keys(["Control", "c"]);
		await seekTimecode("00:00:00:06");
		const beforePaste = await state();
		const pasteStart = await traceStart();
		await browser.keys(["Control", "v"]);
		await settled(pasteStart, ["timeline.edit-animation"]);
		const pasted = await state();
		expect(pasted.revision).toBe(beforePaste.revision + 1);
		expect(opacityKeys(pasted).length).toBe(
			opacityKeys(beforePaste).length + 1,
		);
		expect(speedPoints(pasted).length).toBe(
			speedPoints(beforePaste).length + 1,
		);
		expect(pasted.selectedKeyframes).toEqual(beforePaste.selectedKeyframes);
		const priorIds = new Set([
			...opacityKeys(beforePaste).map((key) => key.id),
			...speedPoints(beforePaste).map((point) => point.id),
		]);
		const createdOpacity = opacityKeys(pasted).filter(
			(key) => !priorIds.has(key.id),
		);
		const createdSpeed = speedPoints(pasted).filter(
			(point) => !priorIds.has(point.id),
		);
		expect(createdOpacity).toHaveLength(1);
		expect(createdSpeed).toHaveLength(1);
		expectDuration(pasted);
		await history(beforePaste, pasted);
		const selectedIndicator = await selectIndicator(0);
		const beforeDrag = await state();
		expect(
			beforeDrag.selectedKeyframes.map((ref) => ref.propertyPath).sort(),
		).toEqual(["opacity", "retime.speed"]);
		const dragStart = await traceStart();
		await browser.execute((indicator) => {
			const bounds = indicator.getBoundingClientRect();
			const x = bounds.left + bounds.width / 2;
			const y = bounds.top + bounds.height / 2;
			indicator.dispatchEvent(
				new MouseEvent("mousedown", {
					bubbles: true,
					cancelable: true,
					clientX: x,
					clientY: y,
					button: 0,
					buttons: 1,
				}),
			);
			document.dispatchEvent(
				new MouseEvent("mousemove", {
					bubbles: true,
					clientX: x - 6,
					clientY: y,
					buttons: 1,
				}),
			);
			document.dispatchEvent(
				new MouseEvent("mousemove", {
					bubbles: true,
					clientX: x - 12,
					clientY: y,
					buttons: 1,
				}),
			);
			document.dispatchEvent(
				new MouseEvent("mouseup", {
					bubbles: true,
					clientX: x - 12,
					clientY: y,
					button: 0,
				}),
			);
		}, selectedIndicator);
		await settled(dragStart, [
			"timeline.edit-animation",
			"timeline.edit-retime",
		]);
		const dragged = await state();
		expect(dragged.revision).toBe(beforeDrag.revision + 1);
		expect(dragged.tracks).not.toEqual(beforeDrag.tracks);
		expect(
			opacityKeys(dragged)
				.map((key) => key.id)
				.sort(),
		).toEqual(
			opacityKeys(beforeDrag)
				.map((key) => key.id)
				.sort(),
		);
		expect(
			speedPoints(dragged)
				.map((point) => point.id)
				.sort(),
		).toEqual(
			speedPoints(beforeDrag)
				.map((point) => point.id)
				.sort(),
		);
		expectDuration(dragged);
		await history(beforeDrag, dragged);
		await reopen(dragged);
		await browser.saveScreenshot(
			join(
				process.env.RIMECUT_E2E_RESULTS ?? "e2e-results",
				"native-animation-mixed-reopened.png",
			),
		);
	});
});
