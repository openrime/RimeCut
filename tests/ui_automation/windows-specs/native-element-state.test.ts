import { join } from "node:path";
import { parseTimelineEditCommand } from "@rimecut/api/headless";
import type { EditorCore } from "../../../apps/web/src/core";
import type { SceneTracks } from "../../../apps/web/src/lib/timeline";
import { prepareWindowsProject } from "../helpers/windows-history";
import {
	expectSettledWorkerEdit,
	observeWorkerEdits,
	readWorkerEdits,
} from "../helpers/worker-observer";

type EditorWindow = Window & { __rimecutEditor?: EditorCore };
type State = { revision: number; tracks: SceneTracks };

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
					throw new Error("UI differs from Session");
				done({ revision: snapshot.revision.counter, tracks: scene.tracks });
			})().catch((error) => done({ failure: String(error) }));
		},
	);
	if ("failure" in result) throw new Error(result.failure);
	return result;
}

async function action(operation: "audio" | "save" | "negatives" | "media") {
	const result = await browser.executeAsync<
		{ statuses?: string[]; hasAudio?: boolean; failure?: string },
		[typeof operation]
	>((operation, done) => {
		void (async () => {
			const editor = (window as EditorWindow).__rimecutEditor;
			if (!editor) throw new Error("production editor missing");
			const scene = editor.scenes.getActiveScene();
			const clip = scene.tracks.main.elements[0];
			if (!clip || clip.type !== "video")
				throw new Error("real imported video missing");
			if (operation === "media") {
				const asset = editor.media
					.getAssets()
					.find((asset) => asset.id === clip.mediaId);
				if (!asset || asset.type !== "video")
					throw new Error("real video asset missing");
				done({ hasAudio: asset.hasAudio });
				return;
			}
			if (operation === "audio")
				await editor.timeline.toggleSourceAudioSeparation({
					trackId: scene.tracks.main.id,
					elementId: clip.id,
				});
			if (operation === "save") await editor.save.flush();
			if (operation === "negatives") {
				const session = editor.getHeadlessSession();
				if (!session) throw new Error("production Session missing");
				const snapshot = await session.snapshot();
				const audioTrack = scene.tracks.audio.find(
					(track) => track.elements.length > 0,
				);
				const audio = audioTrack?.elements[0];
				if (!audio || !audioTrack) throw new Error("extracted audio missing");
				const commands = [
					{
						kind: "timeline.set-element-state" as const,
						payload: {
							payloadVersion: 1 as const,
							elementId: audio.id,
							sourceTrackId: audioTrack.id,
							hidden: true,
						},
					},
					{
						kind: "timeline.toggle-source-audio" as const,
						payload: {
							payloadVersion: 1 as const,
							elementId: clip.id,
							sourceTrackId: scene.tracks.main.id,
							audioElementId: audio.id,
							newTrackId: "native-state-collision-track",
							mediaAvailable: true,
							mediaHasAudio: true,
						},
					},
				];
				const statuses: string[] = [];
				for (const [index, command] of commands.entries()) {
					const outcome = await session.executeEdit({
						...command,
						commandId: `native-state-negative-${index}-${snapshot.revision.counter}`,
						expectedRevision: snapshot.revision.counter,
						sceneId: scene.id,
					});
					statuses.push(outcome.status);
				}
				done({ statuses });
				return;
			}
			done({});
		})().catch((error) => done({ failure: String(error) }));
	}, operation);
	if (result.failure) throw new Error(result.failure);
	return result;
}

async function history(before: State, after: State) {
	await browser.keys(["Control", "z"]);
	await browser.waitUntil(
		async () => (await state()).revision > after.revision,
		{ timeout: 30_000 },
	);
	const undone = await state();
	expect(undone.revision).toBe(after.revision + 1);
	expect(undone.tracks).toEqual(before.tracks);
	await browser.keys(["Control", "Shift", "z"]);
	await browser.waitUntil(
		async () => (await state()).revision > undone.revision,
		{ timeout: 30_000 },
	);
	const redone = await state();
	expect(redone.revision).toBe(undone.revision + 1);
	expect(redone.tracks).toEqual(after.tracks);
}

async function reopen(expected: SceneTracks) {
	await action("save");
	await browser.refresh();
	await $('[data-testid="timeline-element"]').waitForExist({ timeout: 30_000 });
	await browser.waitUntil(
		async () =>
			JSON.stringify((await state()).tracks) === JSON.stringify(expected),
		{ timeout: 30_000 },
	);
}

async function screenshot(name: string) {
	if (!process.env.RIMECUT_E2E_RESULTS) return;
	await $('section[aria-label="Timeline"]').waitForDisplayed({
		timeout: 30_000,
	});
	await browser.saveScreenshot(
		join(process.env.RIMECUT_E2E_RESULTS, `native-element-state-${name}.png`),
	);
}

describe("Native production element state", () => {
	it("hides the selected video through its actual context menu in one typed batch and restores history after reopening", async () => {
		await prepareWindowsProject();
		const clip = await $('[data-testid="timeline-element"]');
		await clip.click();
		await observeWorkerEdits();
		const before = await state();
		const start = (await readWorkerEdits()).length;
		await browser.execute(() => {
			const target = document.querySelector<HTMLElement>(
				'[data-testid="timeline-element"]',
			);
			if (!target) throw new Error("timeline clip missing");
			const bounds = target.getBoundingClientRect();
			target.dispatchEvent(
				new MouseEvent("contextmenu", {
					bubbles: true,
					cancelable: true,
					button: 2,
					buttons: 2,
					clientX: bounds.left + bounds.width / 2,
					clientY: bounds.top + Math.min(bounds.height / 2, 20),
				}),
			);
		});
		const hide = await $(
			'//*[@role="menuitem" and starts-with(normalize-space(.),"Hide")]',
		);
		await hide.waitForDisplayed({ timeout: 15_000 });
		await hide.click();
		await expectSettledWorkerEdit(start, "timeline.batch");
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
			throw new Error("visibility command missing");
		const command = parseTimelineEditCommand(request.payload.command);
		expect(command?.kind).toBe("timeline.batch");
		expect(JSON.stringify(command)).toContain(
			'"kind":"timeline.set-element-state"',
		);
		expect(JSON.stringify(command)).toContain('"hidden":true');
		const hidden = await state();
		expect(hidden.revision).toBe(before.revision + 1);
		expect(hidden.tracks.main.elements[0]).toEqual({
			...before.tracks.main.elements[0],
			hidden: true,
		});
		await screenshot("hidden-preview-and-timeline");
		await history(before, hidden);
		await reopen(hidden.tracks);
		expect((await state()).tracks).toEqual(hidden.tracks);
	});

	it("extracts real source audio once, recovers without deleting it, reextracts, rejects collisions, and persists every track", async () => {
		await prepareWindowsProject();
		// Both Windows runners generate WINDOWS_FIXTURE with a real sine/AAC stream.
		// Do not fabricate hasAudio: extraction must use the imported media metadata.
		expect((await action("media")).hasAudio).toBe(true);
		await $('[data-testid="timeline-element"]').click();
		await observeWorkerEdits();
		const before = await state();
		const source = before.tracks.main.elements[0];
		if (source.type !== "video") throw new Error("expected video");
		const start = (await readWorkerEdits()).length;
		await $('button[aria-label="Extract audio"]').click();
		await expectSettledWorkerEdit(start, "timeline.toggle-source-audio");
		const extracted = await state();
		expect(extracted.revision).toBe(before.revision + 1);
		expect(extracted.tracks.main.elements[0]).toEqual({
			...source,
			isSourceAudioEnabled: false,
		});
		const audios = extracted.tracks.audio.flatMap((track) => track.elements);
		expect(audios).toHaveLength(1);
		const audio = audios[0];
		expect(audio.type).toBe("audio");
		if (audio.type !== "audio" || audio.sourceType !== "upload")
			throw new Error("expected extracted upload audio");
		for (const key of [
			"startTime",
			"duration",
			"trimStart",
			"trimEnd",
			"mediaId",
			"sourceDuration",
		] as const)
			expect(audio[key]).toEqual(source[key]);
		expect(audio.id).not.toBe(source.id);
		expect(audio.params.volume).toBe(source.params.volume ?? 0);
		expect(audio.params.muted).toBe(source.params.muted ?? false);
		expect(
			Object.keys(audio.animations ?? {}).every((key) => key === "volume"),
		).toBe(true);
		await screenshot("extracted-preview-and-timeline");
		await history(before, extracted);
		const recoveryBefore = await state();
		const recoveryStart = (await readWorkerEdits()).length;
		await action("audio");
		await expectSettledWorkerEdit(
			recoveryStart,
			"timeline.toggle-source-audio",
		);
		const recovered = await state();
		expect(recovered.revision).toBe(recoveryBefore.revision + 1);
		expect(recovered.tracks.audio).toEqual(extracted.tracks.audio);
		expect(recovered.tracks.main.elements[0]).toEqual({
			...source,
			isSourceAudioEnabled: true,
		});
		await history(recoveryBefore, recovered);
		const negativeBefore = await state();
		const negative = await action("negatives");
		expect(negative.statuses).toEqual(["failed", "failed"]);
		expect(await state()).toEqual(negativeBefore);
		const againStart = (await readWorkerEdits()).length;
		await action("audio");
		await expectSettledWorkerEdit(againStart, "timeline.toggle-source-audio");
		const again = await state();
		expect(again.revision).toBe(negativeBefore.revision + 1);
		const againAudio = again.tracks.audio.flatMap((track) => track.elements);
		expect(againAudio).toHaveLength(2);
		expect(new Set(againAudio.map((element) => element.id)).size).toBe(2);
		expect(againAudio).toContainEqual(audio);
		await reopen(again.tracks);
		expect((await state()).tracks).toEqual(again.tracks);
		await screenshot("reopened-full-tracks");
	});
});
