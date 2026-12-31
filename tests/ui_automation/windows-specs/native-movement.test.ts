import { parseTimelineEditCommand } from "@rimecut/api/headless";
import type {
	ProjectDocument,
	TimelineMovementPreset,
} from "@rimecut/api/headless";
import { join } from "node:path";
import type { EditorCore } from "../../../apps/web/src/core";
import type { MovementIntent } from "../../../apps/web/src/core/managers/movement-intent";
import type { EditorSelectionSnapshot } from "../../../apps/web/src/lib/selection/editor-selection";
import type { SceneTracks } from "../../../apps/web/src/lib/timeline";
import { importMedia } from "../helpers/editor";
import {
	commitNativeInput,
	setNativeInputDraft,
} from "../helpers/native-input";
import {
	prepareWindowsProject,
	seekTimecode,
	selectTimelineClip,
	TICKS_PER_SECOND,
} from "../helpers/windows-history";
import { readPreviewCenterPixel } from "../helpers/windows-preview";
import {
	observeWorkerEdits,
	readWorkerEdits,
} from "../helpers/worker-observer";

type EditorWindow = Window & { __rimecutEditor?: EditorCore };
type State = {
	document: ProjectDocument;
	tracks: SceneTracks;
	selection: EditorSelectionSnapshot;
	revision: number;
	historyLength: number;
	redoLength: number;
};
type Target = { trackId: string; elementId: string };

// Read-only bridge: compares the complete native document scene with the UI,
// including the actual Zustand movement selection exposed by SelectionManager.
async function state(): Promise<State> {
	const result = await browser.executeAsync<
		(State & { nativeTracks: unknown }) | { error: string },
		[]
	>((done) => {
		void (async () => {
			const editor = (window as EditorWindow).__rimecutEditor;
			if (!editor) throw new Error("production editor missing");
			const session = editor.getHeadlessSession();
			if (!session) throw new Error("production Session missing");
			const document = await session.snapshot();
			const scene = editor.scenes.getActiveScene();
			const payload = document.scenes.find(
				(entry) => entry.sceneId === scene.id,
			)?.payload;
			const stored =
				payload && typeof payload === "object" && "scenePayload" in payload
					? payload.scenePayload
					: payload;
			if (!stored || typeof stored !== "object" || !("tracks" in stored))
				throw new Error("native scene tracks missing");
			done({
				document,
				tracks: scene.tracks,
				nativeTracks: stored.tracks,
				selection: editor.selection.getSnapshot(),
				revision: document.revision.counter,
				historyLength: editor.command.getHistoryEntries().length,
				redoLength: editor.command.getRedoEntries().length,
			});
		})().catch((error) => done({ error: String(error) }));
	});
	if ("error" in result) throw new Error(result.error);
	expect(result.nativeTracks).toEqual(result.tracks);
	const { nativeTracks: _nativeTracks, ...value } = result;
	return value;
}

function clip(value: State, target: Target) {
	const track = [value.tracks.main, ...value.tracks.overlay].find(
		(entry) => entry.id === target.trackId,
	);
	const element = track?.elements.find(
		(entry) => entry.id === target.elementId,
	);
	if (!element || element.type !== "video")
		throw new Error("imported panoramic video missing");
	return element;
}

async function selectPanoramicClip(): Promise<void> {
	const index = await browser.execute(() =>
		Array.from(
			document.querySelectorAll('[data-testid="timeline-element"]'),
		).findIndex((entry) => entry.textContent?.includes("test-panoramic.mp4")),
	);
	if (index < 0)
		throw new Error("imported panorama clip selection surface missing");
	await selectTimelineClip(index);
}

function range(value: State, target: Target, index = 0) {
	const movement = clip(value, target).movements?.[index];
	if (!movement) throw new Error(`movement ${index} missing`);
	return movement;
}

function simplePreset(
	id: string,
	from = 100,
	to = 160,
): TimelineMovementPreset {
	return {
		id,
		label: id,
		duration: TICKS_PER_SECOND / 2,
		params: { "panorama.mode": "little-planet" },
		channels: {
			"panorama.fov": [
				{ time: 0, value: from },
				{ time: 1, value: to },
			],
		},
	};
}

async function traceStart() {
	return (await readWorkerEdits()).length;
}

async function settled(
	start: number,
	actions: string[],
	status: "applied" | "failed" | "unchanged" = "applied",
) {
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
	const trace = (await readWorkerEdits()).slice(start);
	const requests = trace.filter((entry) => entry.direction === "request");
	for (const request of requests.filter((entry) => entry.method === "apply")) {
		const payload = request.payload;
		if (!payload || typeof payload !== "object" || !("command" in payload))
			throw new Error("apply command missing");
		const command = payload.command;
		if (!command || typeof command !== "object" || !("kind" in command))
			throw new Error("apply kind missing");
		expect(command.kind).not.toBe("project.commit-timeline");
	}
	const edits = requests.filter((entry) => entry.method === "executeEdit");
	expect(edits).toHaveLength(1);
	const request = edits[0];
	if (
		!request?.payload ||
		typeof request.payload !== "object" ||
		!("command" in request.payload)
	)
		throw new Error("native edit command missing");
	const command = parseTimelineEditCommand(request.payload.command);
	if (!command) throw new Error("strict movement command parsing failed");
	const operations =
		command.kind === "timeline.batch" ? command.payload.operations : [command];
	expect(operations.map((operation) => operation.kind)).toEqual(
		actions.map(() => "timeline.edit-movement"),
	);
	expect(
		operations.map((operation) =>
			"action" in operation.payload ? operation.payload.action : null,
		),
	).toEqual(actions);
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
	expect(response.value).toMatchObject({ status });
	return command;
}

function oneHistory(before: State, after: State) {
	expect(after.revision).toBe(before.revision + 1);
	expect(after.historyLength).toBe(before.historyLength + 1);
	expect(after.redoLength).toBe(0);
	// The imported 2-second overlay is the longest scene element. Semantic
	// finalization also repairs the legacy settings path's stale zero duration.
	expect(after.document.timeline).toEqual({
		...before.document.timeline,
		durationMicroseconds: 2_000_000,
	});
}

async function history(before: State, after: State) {
	// Close popovers and remove numeric focus before invoking the real application shortcuts.
	await browser.keys("Escape");
	await browser.execute(() =>
		(document.activeElement as HTMLElement | null)?.blur(),
	);
	await browser.keys(["Control", "z"]);
	await browser.waitUntil(
		async () => (await state()).revision > after.revision,
		{ timeout: 30_000 },
	);
	const undone = await state();
	expect(undone.tracks).toEqual(before.tracks);
	expect(undone.document.timeline).toEqual(before.document.timeline);
	expect(undone.selection).toEqual(before.selection);
	expect(undone.historyLength).toBe(before.historyLength);
	expect(undone.redoLength).toBe(1);
	await browser.keys(["Control", "Shift", "z"]);
	await browser.waitUntil(
		async () => (await state()).revision > undone.revision,
		{ timeout: 30_000 },
	);
	const redone = await state();
	expect(redone.tracks).toEqual(after.tracks);
	expect(redone.document.timeline).toEqual(after.document.timeline);
	expect(redone.selection).toEqual(after.selection);
	expect(redone.historyLength).toBe(after.historyLength);
	expect(redone.redoLength).toBe(0);
}

async function reopen(expected: State) {
	const result = await browser.executeAsync<{ error?: string }, []>((done) => {
		void (async () => {
			const editor = (window as EditorWindow).__rimecutEditor;
			if (!editor) throw new Error("production editor missing");
			await editor.save.flush();
			done({});
		})().catch((error) => done({ error: String(error) }));
	});
	if (result.error) throw new Error(result.error);
	await browser.refresh();
	await $('[data-testid="timeline-element"]').waitForExist({ timeout: 30_000 });
	await browser.waitUntil(
		async () => {
			try {
				expect((await state()).tracks).toEqual(expected.tracks);
				return true;
			} catch {
				return false;
			}
		},
		{ timeout: 30_000 },
	);
	expect((await state()).document.timeline).toEqual(expected.document.timeline);
}

async function prepare(): Promise<Target> {
	await prepareWindowsProject();
	await importMedia("test-panoramic.mp4", true);
	const target = await browser.waitUntil(
		async () =>
			browser.execute(() => {
				const editor = (window as EditorWindow).__rimecutEditor;
				const asset = editor?.media
					.getAssets()
					.find((entry) => entry.name === "test-panoramic.mp4");
				if (!asset) return false;
				// Eligibility must come from the imported source's real detected metadata.
				if (
					asset.panoramic?.projection !== "equirectangular" ||
					!asset.width ||
					!asset.height ||
					Math.abs(asset.width / asset.height - 2) >= 0.1
				)
					return false;
				const item = document.querySelector(
					`[data-testid="media-item-${asset.id}"]`,
				);
				const add = item?.querySelector<HTMLElement>(
					'[data-testid="add-to-timeline"]',
				);
				if (!add) return false;
				add.click();
				return { mediaId: asset.id };
			}),
		{
			timeout: 30_000,
			timeoutMsg: "actual equirectangular fixture import/add control missing",
		},
	);
	await browser.waitUntil(
		async () => (await $$('[data-testid="timeline-element"]')).length === 2,
		{ timeout: 30_000 },
	);
	await selectPanoramicClip();
	const ref = await browser.execute((mediaId) => {
		const editor = (window as EditorWindow).__rimecutEditor;
		if (!editor) throw new Error("production editor missing");
		const tracks = editor.scenes.getActiveScene().tracks;
		for (const track of [tracks.main, ...tracks.overlay]) {
			const element = track.elements.find(
				(entry) => entry.type === "video" && entry.mediaId === mediaId,
			);
			if (element) return { trackId: track.id, elementId: element.id };
		}
		throw new Error("imported panorama not on timeline");
	}, target.mediaId);
	// Imported panorama clips intentionally start in ERP. Choose the actual
	// digital lens in the production properties UI before movement authoring.
	const panorama = await $('[data-testid="properties-tab-panorama"]');
	await panorama.waitForDisplayed({ timeout: 15_000 });
	if ((await panorama.getAttribute("aria-pressed")) !== "true") {
		await panorama.click();
	}
	await $('//button[@role="combobox" and contains(., "ERP")]').click();
	await $('//*[@role="option" and normalize-space()="Little planet"]').click();
	await browser.waitUntil(
		async () =>
			clip(await state(), ref).params["panorama.mode"] === "little-planet",
		{ timeout: 30_000 },
	);
	const imported = clip(await state(), ref);
	expect(imported.duration).toBeGreaterThanOrEqual(2 * TICKS_PER_SECOND);
	const frame = Math.round((imported.startTime * 30) / TICKS_PER_SECOND);
	await seekTimecode(
		[
			Math.floor(frame / 108000),
			Math.floor(frame / 1800) % 60,
			Math.floor(frame / 30) % 60,
			frame % 30,
		]
			.map((part) => String(part).padStart(2, "0"))
			.join(":"),
	);
	await observeWorkerEdits();
	return ref;
}

// The only authoring bridge is an explicit native public-manager setup. No
// private imports, fake eligibility, complete range snapshots or coarse patches.
async function setupRanges(
	target: Target,
	presets: Array<{ id: string; start: number; preset: TimelineMovementPreset }>,
) {
	const before = await state();
	const start = await traceStart();
	const result = await browser.executeAsync<
		{ error?: string },
		[Target, typeof presets]
	>(
		(ref, entries, done) => {
			void (async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				if (!editor) throw new Error("production editor missing");
				await editor.timeline.editMovementIntents({
					edits: entries.map((entry) => ({
						...ref,
						action: "apply-preset" as const,
						movementId: entry.id,
						startTime: entry.start,
						preset: entry.preset,
					})),
					selectMovement: { ...ref, movementId: entries[0].id },
				});
				done({});
			})().catch((error) => done({ error: String(error) }));
		},
		target,
		presets,
	);
	if (result.error) throw new Error(result.error);
	await settled(
		start,
		presets.map(() => "apply-preset"),
	);
	oneHistory(before, await state());
}

async function selectRange(index = 0) {
	const ranges = await $$(
		'[data-testid="timeline-movement-range"]',
	).getElements();
	const item = ranges[index];
	if (!item) throw new Error(`movement lane ${index} missing`);
	const button = await item.$('button[aria-label^="Select movement range:"]');
	await button.click();
	return item;
}

async function number(testId: string, value: string) {
	const input = await $(`[data-testid="${testId}"]`);
	await input.waitForDisplayed({ timeout: 15_000 });
	await setNativeInputDraft(input, value);
	await commitNativeInput(input);
}

async function screenshot(name: string, target: Target) {
	await selectPanoramicClip();
	await selectRange();
	const imported = clip(await state(), target);
	const frame = Math.round(
		((imported.startTime + TICKS_PER_SECOND / 4) * 30) / TICKS_PER_SECOND,
	);
	await seekTimecode(
		[
			Math.floor(frame / 108000),
			Math.floor(frame / 1800) % 60,
			Math.floor(frame / 30) % 60,
			frame % 30,
		]
			.map((part) => String(part).padStart(2, "0"))
			.join(":"),
	);
	await browser.waitUntil(
		async () => {
			const pixel = await readPreviewCenterPixel();
			return (
				pixel.canvas.width > 0 &&
				pixel.canvas.height > 0 &&
				pixel.pixel[3] > 0 &&
				pixel.pixel.slice(0, 3).some((value) => value > 8)
			);
		},
		{
			timeout: 30_000,
			timeoutMsg: "real panoramic media preview never warmed",
		},
	);
	const selected = await state();
	expect(selected.selection.selectedMovement).toMatchObject(target);
	await $('[data-testid="movement-settings-button"]').click();
	await $('[data-testid="movement-duration-input"]').waitForDisplayed({
		timeout: 15_000,
	});
	await browser.saveScreenshot(
		join(process.env.RIMECUT_E2E_RESULTS ?? "e2e-results", name),
	);
	await browser.keys("Escape");
}

describe("Native production movement authoring", () => {
	it("authors duration/FOV through DOM settings after explicit zero-optional public-manager setup and restores selection through history and reopen", async () => {
		const target = await prepare();
		await setupRanges(target, [
			{
				id: "native-settings",
				start: 0,
				preset: simplePreset("Native settings"),
			},
		]);
		await selectRange();
		const before = await state();
		const original = range(before, target);
		const start = await traceStart();
		await $('[data-testid="movement-settings-button"]').click();
		await number("movement-duration-input", "0.75");
		await number("movement-fov-input", "120");
		await number("movement-end-fov-input", "180");
		expect(await state()).toEqual(before);
		await $('[data-testid="movement-settings-apply"]').click();
		await settled(start, ["update-range", "set-fov-endpoints"]);
		const after = await state();
		oneHistory(before, after);
		const edited = range(after, target);
		expect(edited.id).toBe(original.id);
		expect(edited.duration).toBe(90_000);
		expect(edited.curveStart).toBe(original.curveStart);
		expect(edited.curveEnd).toBe(original.curveEnd);
		// The portable setup preset has a full [0,1] visible window: endpoint
		// math has a direct numeric oracle, independent of the JS evaluator.
		expect(edited.channels["panorama.fov"]?.[0]?.value).toBeCloseTo(120, 8);
		expect(edited.channels["panorama.fov"]?.at(-1)?.value).toBeCloseTo(180, 8);
		await history(before, after);
		await reopen(after);
		await screenshot("native-movement-settings-reopened.png", target);
	});

	it("settles lane keyboard/resize and graph channel/gap curves without rewriting raw range identities, then removes and restores selection", async () => {
		const target = await prepare();
		await setupRanges(target, [
			{
				id: "native-lane-a",
				start: 0,
				preset: simplePreset("Native lane A", 100, 140),
			},
			{
				id: "native-lane-b",
				start: 120_000,
				preset: simplePreset("Native lane B", 200, 240),
			},
		]);
		let item = await selectRange();
		let before = await state();
		let start = await traceStart();
		const select = await item.$('button[aria-label^="Select movement range:"]');
		await browser.execute(
			(button) =>
				button.dispatchEvent(
					new KeyboardEvent("keydown", {
						key: "ArrowLeft",
						bubbles: true,
						cancelable: true,
					}),
				),
			select,
		);
		const boundary = await settled(start, ["update-range"], "unchanged");
		if (boundary.kind !== "timeline.batch")
			throw new Error("movement nudge must use semantic batch");
		expect(boundary.payload.operations[0]?.payload).toMatchObject({
			timingPolicy: "nudge",
			startTime: -4000,
		});
		expect(await state()).toEqual(before);
		start = await traceStart();
		await browser.execute(
			(button) =>
				button.dispatchEvent(
					new KeyboardEvent("keydown", {
						key: "ArrowRight",
						bubbles: true,
						cancelable: true,
					}),
				),
			select,
		);
		await settled(start, ["update-range"]);
		let after = await state();
		oneHistory(before, after);
		expect(range(after, target)).toEqual({
			...range(before, target),
			startTime: 4000,
		});
		before = after;
		start = await traceStart();
		item = await selectRange();
		// React listens to pointer-named events; MouseEvent supplies the same
		// client/button fields on native WebDriver without synthetic pointer APIs.
		await browser.execute(async (fieldset) => {
			const handle = fieldset.querySelector<HTMLElement>(
				"div.cursor-ew-resize.right-0",
			);
			if (!handle) throw new Error("movement right resize controller missing");
			const rect = handle.getBoundingClientRect();
			const x = rect.left + rect.width / 2;
			const y = rect.top + rect.height / 2;
			handle.dispatchEvent(
				new MouseEvent("pointerdown", {
					bubbles: true,
					cancelable: true,
					button: 0,
					buttons: 1,
					clientX: x,
					clientY: y,
				}),
			);
			await new Promise<void>((resolve) =>
				requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
			);
			window.dispatchEvent(
				new MouseEvent("pointermove", {
					bubbles: true,
					buttons: 1,
					clientX: x + 6,
					clientY: y,
				}),
			);
			await new Promise<void>((resolve) =>
				requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
			);
			window.dispatchEvent(
				new MouseEvent("pointerup", {
					bubbles: true,
					button: 0,
					clientX: x + 6,
					clientY: y,
				}),
			);
		}, item);
		await settled(start, ["update-range"]);
		after = await state();
		oneHistory(before, after);
		const resized = range(after, target);
		expect(resized.duration).toBeGreaterThan(range(before, target).duration);
		expect(resized).toEqual({
			...range(before, target),
			duration: resized.duration,
		});
		expect(range(after, target, 1)).toEqual(range(before, target, 1));
		await item.$('[data-testid="movement-curve-button"]').click();
		before = await state();
		start = await traceStart();
		await $('//button[.//span[normalize-space()="Ease in"]]').click();
		await settled(start, ["set-channel-curve"]);
		after = await state();
		oneHistory(before, after);
		expect(range(after, target).channels["panorama.fov"]?.[0]?.easing).toEqual([
			0.8, 0, 1, 1,
		]);
		await $(
			'//button[normalize-space()="Transition to next movement"]',
		).click();
		before = await state();
		start = await traceStart();
		await $('//button[.//span[normalize-space()="Ease out"]]').click();
		await settled(start, ["set-transition-easing"]);
		after = await state();
		oneHistory(before, after);
		expect(range(after, target)).toEqual({
			...range(before, target),
			transitionEasing: [0, 0, 0.2, 1],
		});
		await browser.keys("Escape");
		await selectRange();
		before = await state();
		start = await traceStart();
		await $('[data-testid="movement-delete-button"]').click();
		await settled(start, ["remove"]);
		after = await state();
		oneHistory(before, after);
		expect(clip(after, target).movements).toEqual([range(before, target, 1)]);
		expect(after.selection.selectedMovement).toBeUndefined();
		await history(before, after);
		await reopen(after);
		await screenshot("native-movement-lane-graph-reopened.png", target);
	});

	it("rejects invalid DOM settings and a late manual-channel ownership conflict atomically on the actual native owner", async () => {
		const target = await prepare();
		await setupRanges(target, [
			{
				id: "native-negative",
				start: 0,
				preset: simplePreset("Native negative"),
			},
		]);
		await selectRange();
		await $('[data-testid="movement-settings-button"]').click();
		let before = await state();
		let start = await traceStart();
		await number("movement-duration-input", "0");
		// Dispatching submit exercises the form's own validation, including on
		// hosts whose HTML number validity intercepts native button submission.
		await browser.execute(() => {
			const input = document.querySelector(
				'[data-testid="movement-duration-input"]',
			);
			input
				?.closest("form")
				?.dispatchEvent(
					new Event("submit", { bubbles: true, cancelable: true }),
				);
		});
		await $('[role="alert"]').waitForDisplayed({ timeout: 15_000 });
		expect(await state()).toEqual(before);
		expect(
			(await readWorkerEdits())
				.slice(start)
				.filter((entry) => entry.method === "executeEdit"),
		).toHaveLength(0);
		await browser.keys("Escape");
		// Native presets inherit every camera channel, so create a manual key
		// on ordinary opacity through its real properties UI instead.
		await $('[data-testid="properties-tab-blending"]').click();
		const toggle = await $('button[title="Toggle opacity keyframe"]');
		await toggle.waitForEnabled({ timeout: 15_000 });
		const manualStart = await traceStart();
		await toggle.click();
		await browser.waitUntil(
			async () =>
				(await readWorkerEdits())
					.slice(manualStart)
					.some(
						(entry) =>
							entry.direction === "response" && entry.method === "executeEdit",
					),
			{ timeout: 30_000 },
		);
		before = await state();
		expect(clip(before, target).animations?.opacity).toMatchObject({
			keys: [expect.objectContaining({ value: 1 })],
		});
		start = await traceStart();
		const rejected = await browser.executeAsync<
			{ rejection?: string },
			[Target]
		>((ref, done) => {
			void (async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				if (!editor) throw new Error("production editor missing");
				const edits: MovementIntent[] = [
					{
						...ref,
						action: "update-range",
						movementId: "native-negative",
						duration: 48_000,
					},
					{
						...ref,
						action: "apply-preset",
						movementId: "native-conflicting-opacity",
						startTime: 120_000,
						preset: {
							id: "native-conflicting-opacity",
							label: "Conflicting opacity",
							duration: 60_000,
							params: {},
							channels: {
								opacity: [
									{ time: 0, value: 0.6 },
									{ time: 1, value: 0.9 },
								],
							},
						},
					},
				];
				await editor.timeline.editMovementIntents({ edits });
				done({});
			})().catch((error) => done({ rejection: String(error) }));
		}, target);
		expect(rejected.rejection).toMatch(/manual|keyframe|ownership|channel/i);
		const command = await settled(
			start,
			["update-range", "apply-preset"],
			"failed",
		);
		expect(command.kind).toBe("timeline.batch");
		expect(await state()).toEqual(before);
		// Also cover the additive standalone public contract, without a manager
		// wrapper: an overlap must fail on the native owner, not JS validation.
		start = await traceStart();
		const standalone = await browser.executeAsync<
			{ outcome?: string; rejection?: string },
			[Target]
		>((ref, done) => {
			void (async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				const session = editor?.getHeadlessSession();
				if (!editor || !session) throw new Error("production Session missing");
				const result = await session.executeEdit({
					kind: "timeline.edit-movement",
					commandId: "native-overlap-rejection",
					expectedRevision: session.describe().revision.counter,
					sceneId: editor.scenes.getActiveScene().id,
					payload: {
						payloadVersion: 1,
						sourceTrackId: ref.trackId,
						elementId: ref.elementId,
						action: "apply-preset",
						movementId: "native-overlap",
						startTime: 1000,
						preset: {
							id: "native-overlap",
							label: "Overlap",
							duration: 60_000,
							params: {},
							channels: {
								"panorama.fov": [
									{ time: 0, value: 100 },
									{ time: 1, value: 140 },
								],
							},
						},
					},
				});
				done({ outcome: result.status });
			})().catch((error) => done({ rejection: String(error) }));
		}, target);
		if (standalone.rejection) throw new Error(standalone.rejection);
		expect(standalone.outcome).toBe("failed");
		expect((await settled(start, ["apply-preset"], "failed")).kind).toBe(
			"timeline.edit-movement",
		);
		expect(await state()).toEqual(before);
		await reopen(before);
	});

	it("uses an available movement asset button or records unavailable preset UI without substituting API authoring", async () => {
		const target = await prepare();
		const before = await state();
		const start = await traceStart();
		const movementTab = await $('[data-testid="assets-tab-movement"]');
		if (!(await movementTab.isExisting())) {
			console.log(
				"Movement asset UI unavailable: no tab is rendered when registered presets are empty; asset-button authoring is not covered in this configuration.",
			);
			expect(clip(before, target).movements).toBeUndefined();
			expect(
				(await readWorkerEdits())
					.slice(start)
					.filter((entry) => entry.method === "executeEdit"),
			).toHaveLength(0);
			expect(await state()).toEqual(before);
			return;
		}
		await movementTab.click();
		await $('[data-testid="add-to-timeline"]').waitForExist({
			timeout: 15_000,
		});
		await browser.execute(() => {
			const button = document.querySelector<HTMLElement>(
				'[data-testid="add-to-timeline"]',
			);
			if (!button) throw new Error("registered movement asset button missing");
			button.click();
		});
		const command = await settled(start, ["apply-preset"]);
		const operation =
			command.kind === "timeline.batch"
				? command.payload.operations[0]
				: command;
		if (
			operation?.kind !== "timeline.edit-movement" ||
			operation.payload.action !== "apply-preset"
		)
			throw new Error("movement asset must dispatch the native preset action");
		const after = await state();
		oneHistory(before, after);
		expect(clip(after, target).movements).toHaveLength(1);
		expect(range(after, target).presetId).toBe(operation.payload.preset.id);
		await history(before, after);
		await reopen(after);
	});
});
