import { join } from "node:path";
import { parseTimelineEditCommand } from "@rimecut/api/headless";
import type { EditorCore } from "../../../apps/web/src/core";
import type { SceneTracks } from "../../../apps/web/src/lib/timeline";
import {
	commitNativeInput,
	setNativeInputDraft,
} from "../helpers/native-input";
import { prepareWindowsProject } from "../helpers/windows-history";
import {
	expectSettledWorkerEdit,
	observeWorkerEdits,
	readWorkerEdits,
} from "../helpers/worker-observer";
type EditorWindow = Window & { __rimecutEditor?: EditorCore };
type State = { revision: number; tracks: SceneTracks };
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
				const stored = snapshot.scenes.find(
					(entry) => entry.sceneId === scene.id,
				)?.payload;
				const inner =
					stored && typeof stored === "object" && "scenePayload" in stored
						? stored.scenePayload
						: stored;
				if (
					!inner ||
					typeof inner !== "object" ||
					!("tracks" in inner) ||
					JSON.stringify(inner.tracks) !== JSON.stringify(scene.tracks)
				)
					throw new Error("Session/UI tracks differ");
				done({ revision: snapshot.revision.counter, tracks: scene.tracks });
			})().catch((error) => done({ failure: String(error) }));
		},
	);
	if ("failure" in value) throw new Error(value.failure);
	return value;
}
async function action(
	operation: "add" | "params" | "reorder" | "negative" | "save",
) {
	const value = await browser.executeAsync<
		{ id?: string; rejected?: string; failure?: string },
		[typeof operation]
	>((operation, done) => {
		void (async () => {
			const editor = (window as EditorWindow).__rimecutEditor;
			if (!editor) throw new Error("production editor missing");
			const scene = editor.scenes.getActiveScene();
			const clip = scene.tracks.main.elements[0];
			if (!clip || clip.type !== "video")
				throw new Error("imported video missing");
			const common = { trackId: scene.tracks.main.id, elementId: clip.id };
			if (operation === "add") {
				done({
					id: await editor.timeline.addClipEffect({
						...common,
						effectType: "effect-brightness",
						initialParams: { bright: 0.1 },
					}),
				});
				return;
			}
			if (operation === "params") {
				const effect = clip.effects?.[0];
				if (!effect) throw new Error("effect missing");
				await editor.timeline.updateClipEffectParams({
					...common,
					effectId: effect.id,
					params: { bright: 0.2 },
				});
			}
			if (operation === "reorder")
				await editor.timeline.reorderClipEffects({
					...common,
					fromIndex: 0,
					toIndex: 1,
				});
			if (operation === "save") await editor.save.flush();
			if (operation === "negative") {
				const session = editor.getHeadlessSession();
				if (!session) throw new Error("Session missing");
				const snapshot = await session.snapshot();
				const result = await session.executeEdit({
					kind: "timeline.edit-effect",
					commandId: `bad-effect-index-${snapshot.revision.counter}`,
					expectedRevision: snapshot.revision.counter,
					sceneId: scene.id,
					payload: {
						payloadVersion: 1,
						elementId: clip.id,
						sourceTrackId: scene.tracks.main.id,
						action: "reorder",
						fromIndex: 999,
						toIndex: 0,
					},
				});
				done({ rejected: result.status });
				return;
			}
			done({});
		})().catch((error) => done({ failure: String(error) }));
	}, operation);
	if (value.failure) throw new Error(value.failure);
	return value;
}
async function commandSince(start: number) {
	await expectSettledWorkerEdit(start, "timeline.edit-effect");
	const requests = (await readWorkerEdits())
		.slice(start)
		.filter((entry) => entry.direction === "request");
	for (const request of requests) {
		if (request.method === "apply")
			throw new Error("effect edit submitted a coarse project command");
	}
	const request = requests.find((entry) => entry.method === "executeEdit");
	if (
		!request?.payload ||
		typeof request.payload !== "object" ||
		!("command" in request.payload)
	)
		throw new Error("effect wire missing");
	const command = parseTimelineEditCommand(request.payload.command);
	if (!command) throw new Error("typed effect command missing");
	return command;
}
async function history(before: State, after: State) {
	await browser.keys(["Control", "z"]);
	await browser.waitUntil(
		async () => (await state()).revision > after.revision,
		{ timeout: 30000 },
	);
	const undone = await state();
	expect(undone.tracks).toEqual(before.tracks);
	await browser.keys(["Control", "Shift", "z"]);
	await browser.waitUntil(
		async () => (await state()).revision > undone.revision,
		{ timeout: 30000 },
	);
	expect((await state()).tracks).toEqual(after.tracks);
}
describe("Native complete clip effects", () => {
	it("commits actual property preview, updates, toggles, reorders and removes effects with one Session history unit each and durable reopen", async () => {
		await prepareWindowsProject();
		await $('[data-testid="timeline-element"]').click();
		await observeWorkerEdits();
		let start = (await readWorkerEdits()).length;
		const before = await state();
		const first = await action("add");
		if (!first.id) throw new Error("effect identity missing");
		const add = await commandSince(start);
		expect(add).toMatchObject({
			kind: "timeline.edit-effect",
			payload: {
				action: "add",
				effect: {
					id: first.id,
					type: "effect-brightness",
					enabled: true,
					params: { bright: 0.1 },
				},
			},
		});
		const added = await state();
		expect(added.revision).toBe(before.revision + 1);
		await history(before, added);
		await $('[data-testid="properties-tab-effects"]').click();
		const input = await $(
			'//li[.//button[@aria-label="Toggle Brightness"]]//input',
		);
		await input.waitForDisplayed({ timeout: 30000 });
		const previewBefore = await state();
		start = (await readWorkerEdits()).length;
		await setNativeInputDraft(input, "0.42");
		expect(await state()).toEqual(previewBefore);
		await commitNativeInput(input);
		await expectSettledWorkerEdit(start, "timeline.batch");
		const previewRequests = (await readWorkerEdits())
			.slice(start)
			.filter((entry) => entry.direction === "request");
		expect(previewRequests.some((entry) => entry.method === "apply")).toBe(
			false,
		);
		const preview = await state();
		expect(preview.revision).toBe(previewBefore.revision + 1);
		const clip = preview.tracks.main.elements[0];
		if (clip.type !== "video") throw new Error("video missing");
		expect(clip.effects?.[0]).toMatchObject({
			id: first.id,
			params: { bright: 0.42 },
		});
		await history(previewBefore, preview);
		start = (await readWorkerEdits()).length;
		await $('button[aria-label="Toggle Brightness"]').click();
		const toggle = await commandSince(start);
		expect(toggle).toMatchObject({
			kind: "timeline.edit-effect",
			payload: { action: "set-enabled", effectId: first.id, enabled: false },
		});
		const disabled = await state();
		await history(preview, disabled);
		await action("params");
		const updated = await state();
		const video = updated.tracks.main.elements[0];
		if (video.type !== "video") throw new Error("video missing");
		expect(video.effects?.[0]).toMatchObject({
			id: first.id,
			enabled: false,
			params: { bright: 0.2 },
		});
		const second = await action("add");
		if (!second.id) throw new Error("second effect identity missing");
		const reorderBefore = await state();
		start = (await readWorkerEdits()).length;
		await action("reorder");
		expect(await commandSince(start)).toMatchObject({
			kind: "timeline.edit-effect",
			payload: { action: "reorder", fromIndex: 0, toIndex: 1 },
		});
		const reordered = await state();
		const reorderedVideo = reordered.tracks.main.elements[0];
		if (reorderedVideo.type !== "video") throw new Error("video missing");
		expect(reorderedVideo.effects?.map((effect) => effect.id)).toEqual([
			second.id,
			first.id,
		]);
		await history(reorderBefore, reordered);
		const negativeBefore = await state();
		expect((await action("negative")).rejected).toBe("failed");
		expect(await state()).toEqual(negativeBefore);
		start = (await readWorkerEdits()).length;
		await $('button[aria-label="Remove Brightness"]').click();
		expect(await commandSince(start)).toMatchObject({
			kind: "timeline.edit-effect",
			payload: { action: "remove", effectId: second.id },
		});
		const removed = await state();
		await history(reordered, removed);
		await action("save");
		if (process.env.RIMECUT_E2E_RESULTS)
			await browser.saveScreenshot(
				join(
					process.env.RIMECUT_E2E_RESULTS,
					"native-effects-property-history.png",
				),
			);
		await browser.refresh();
		await $('[data-testid="timeline-element"]').waitForExist({
			timeout: 30000,
		});
		expect((await state()).tracks).toEqual(removed.tracks);
	});
	it("settles mixed opacity and effects through the production manager as one native transaction and history", async () => {
		await prepareWindowsProject();
		await observeWorkerEdits();
		const start = (await readWorkerEdits()).length;
		const before = await state();
		const outcome = await browser.executeAsync<{ failure?: string }, []>(
			(done) => {
				void (async () => {
					const editor = (window as EditorWindow).__rimecutEditor;
					if (!editor) throw new Error("production editor missing");
					const scene = editor.scenes.getActiveScene();
					const clip = scene.tracks.main.elements[0];
					if (clip?.type !== "video") throw new Error("source video missing");
					const depth = editor.command.getHistoryEntries().length;
					editor.timeline.previewElements({
						updates: [
							{
								trackId: scene.tracks.main.id,
								elementId: clip.id,
								updates: {
									params: { ...clip.params, opacity: 0.5 },
									effects: [
										{
											id: "mixed-native-effect",
											type: "effect-brightness",
											enabled: true,
											params: { bright: 0.2 },
										},
									],
								},
							},
						],
					});
					await editor.timeline.commitPreview();
					if (editor.command.getHistoryEntries().length !== depth + 1)
						throw new Error(
							"mixed preview did not record exactly one history entry",
						);
					done({});
				})().catch((error) => done({ failure: String(error) }));
			},
		);
		if (outcome.failure) throw new Error(outcome.failure);
		await expectSettledWorkerEdit(start, "timeline.batch");
		const requests = (await readWorkerEdits())
			.slice(start)
			.filter(
				(entry) =>
					entry.direction === "request" &&
					(entry.method === "apply" || entry.method === "executeEdit"),
			);
		expect(requests).toHaveLength(1);
		expect(requests[0]?.method).toBe("executeEdit");
		const after = await state();
		expect(after.revision).toBe(before.revision + 1);
		const clip = after.tracks.main.elements[0];
		if (clip?.type !== "video")
			throw new Error("source video missing after settlement");
		expect(clip.params.opacity).toBe(0.5);
		expect(clip.effects).toEqual([
			{
				id: "mixed-native-effect",
				type: "effect-brightness",
				enabled: true,
				params: { bright: 0.2 },
			},
		]);
		await history(before, after);
		await action("save");
		if (process.env.RIMECUT_E2E_RESULTS)
			await browser.saveScreenshot(
				join(
					process.env.RIMECUT_E2E_RESULTS,
					"native-mixed-preview-history.png",
				),
			);
		await browser.refresh();
		await $('[data-testid="timeline-element"]').waitForExist({
			timeout: 30000,
		});
		expect((await state()).tracks).toEqual(after.tracks);
	});
});
