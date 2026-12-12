import { join } from "node:path";
import { parseTimelineEditCommand } from "@rimecut/api/headless";
import type { EditorCore } from "../../../apps/web/src/core";
import type { SceneTracks } from "../../../apps/web/src/lib/timeline";
import {
	clearAppState,
	importMedia,
	openNewProject,
	waitForMediaItem,
} from "../helpers/editor";
import { WINDOWS_FIXTURE } from "../helpers/windows-history";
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
				const scene = editor.scenes.getActiveScene();
				const session = editor.getHeadlessSession();
				if (!session) throw new Error("production Session missing");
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

async function action(
	operation:
		| "duplicate"
		| "replace"
		| "preview"
		| "discard"
		| "commit"
		| "negative"
		| "save",
) {
	const result = await browser.executeAsync<
		{ statuses?: string[]; pending?: unknown; failure?: string },
		[typeof operation]
	>((operation, done) => {
		void (async () => {
			const editor = (window as EditorWindow).__rimecutEditor;
			if (!editor) throw new Error("production editor missing");
			const scene = editor.scenes.getActiveScene();
			const track = scene.tracks.main;
			const clip = track.elements[0];
			if (!clip) throw new Error("imported clip missing");
			if (operation === "duplicate")
				await editor.timeline.duplicateElements({
					elements: [{ trackId: track.id, elementId: clip.id }],
				});
			if (operation === "replace")
				await editor.timeline.updateElements({
					updates: [
						scene.tracks.main,
						...scene.tracks.overlay,
						...scene.tracks.audio,
					].flatMap((owner) =>
						owner.elements.map((element) => ({
							trackId: owner.id,
							elementId: element.id,
							patch: { params: { opacity: 0.37, volume: 0.61 } },
						})),
					),
				});
			if (operation === "preview") {
				editor.timeline.previewElements({
					updates: [
						{
							trackId: track.id,
							elementId: clip.id,
							updates: { params: { opacity: 0.22 } },
						},
					],
				});
				done({ pending: editor.timeline.getPreviewElementPatches() });
				return;
			}
			if (operation === "discard") editor.timeline.discardPreview();
			if (operation === "commit") await editor.timeline.commitPreview();
			if (operation === "save") await editor.save.flush();
			if (operation === "negative") {
				const session = editor.getHeadlessSession();
				if (!session) throw new Error("production Session missing");
				const snapshot = await session.snapshot();
				const statuses: string[] = [];
				for (const missing of [false, true]) {
					const outcome = await session.executeEdit({
						kind: "timeline.set-params",
						commandId: `native-params-negative-${missing}-${snapshot.revision.counter}`,
						expectedRevision: missing
							? snapshot.revision.counter
							: snapshot.revision.counter - 1,
						sceneId: scene.id,
						payload: {
							payloadVersion: 1,
							elementId: missing ? "missing-native-element" : clip.id,
							sourceTrackId: track.id,
							mode: "replace",
							params: { opacity: 0.99 },
						},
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
	expect((await state()).tracks).toEqual(after.tracks);
}

async function expectCommand(
	start: number,
	kind: "timeline.batch" | "timeline.set-params",
) {
	await expectSettledWorkerEdit(start, kind);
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
		throw new Error("params command missing");
	const command = parseTimelineEditCommand(request.payload.command);
	if (!command) throw new Error("invalid params command");
	return command;
}

describe("Native production params", () => {
	it("replaces multiple real imported clips once, previews locally, rejects atomically, and persists undo/redo", async () => {
		await browser.url("/projects");
		await clearAppState();
		await openNewProject();
		await importMedia(WINDOWS_FIXTURE, true);
		await waitForMediaItem(30_000);
		await $('[data-testid="add-to-timeline"]').click();
		await $('[data-testid="timeline-element"]').waitForExist({
			timeout: 30_000,
		});
		await action("duplicate");
		await observeWorkerEdits();
		const before = await state();
		const beforeElements = [
			before.tracks.main,
			...before.tracks.overlay,
			...before.tracks.audio,
		].flatMap((track) =>
			track.elements.map((element) => ({ trackId: track.id, element })),
		);
		expect(beforeElements).toHaveLength(2);
		const start = (await readWorkerEdits()).length;
		await action("replace");
		const command = await expectCommand(start, "timeline.batch");
		if (command.kind !== "timeline.batch")
			throw new Error("expected params batch");
		expect(command.payload.operations).toHaveLength(2);
		for (const operation of command.payload.operations) {
			if (operation.kind !== "timeline.set-params")
				throw new Error("unexpected batch operation");
			const owner = beforeElements.find(
				(entry) => entry.element.id === operation.payload.elementId,
			);
			expect(operation).toMatchObject({
				kind: "timeline.set-params",
				payload: {
					sourceTrackId: owner?.trackId,
					mode: "replace",
					params: { opacity: 0.37, volume: 0.61 },
				},
			});
		}
		const after = await state();
		expect(after.revision).toBe(before.revision + 1);
		for (let index = 0; index < 2; index++) {
			const { params: _previous, ...richBefore } =
				beforeElements[index].element;
			const { params, ...richAfter } = [
				after.tracks.main,
				...after.tracks.overlay,
				...after.tracks.audio,
			].flatMap((track) =>
				track.elements.map((element) => ({ trackId: track.id, element })),
			)[index].element;
			expect(richAfter).toEqual(richBefore);
			expect(params).toEqual({ opacity: 0.37, volume: 0.61 });
		}
		await history(before, after);
		const previewBefore = await state();
		const previewStart = (await readWorkerEdits()).length;
		expect((await action("preview")).pending).toEqual([
			{
				elementId: after.tracks.main.elements[0].id,
				patch: { params: { opacity: 0.22 } },
			},
		]);
		expect(await state()).toEqual(previewBefore);
		await action("discard");
		expect(await state()).toEqual(previewBefore);
		expect((await readWorkerEdits()).slice(previewStart)).toEqual([]);
		await action("preview");
		await action("commit");
		await expectCommand(previewStart, "timeline.batch");
		const previewAfter = await state();
		expect(previewAfter.revision).toBe(previewBefore.revision + 1);
		expect(previewAfter.tracks.main.elements[0].params).toEqual({
			opacity: 0.22,
		});
		await history(previewBefore, previewAfter);
		const negativeBefore = await state();
		expect((await action("negative")).statuses).toEqual(["failed", "failed"]);
		expect(await state()).toEqual(negativeBefore);
		await action("save");
		await browser.refresh();
		await $('[data-testid="timeline-element"]').waitForExist({
			timeout: 30_000,
		});
		expect((await state()).tracks).toEqual(previewAfter.tracks);
		if (process.env.RIMECUT_E2E_RESULTS)
			await browser.saveScreenshot(
				join(process.env.RIMECUT_E2E_RESULTS, "native-params-reopened.png"),
			);
	});

	it("commits source params and linked template snapshots with one patch, history unit and durable reopen", async () => {
		const result = await browser.executeAsync<
			{
				failure?: string;
				before?: string;
				after?: string;
				undone?: string;
				redone?: string;
				propagated?: boolean;
				revisionDelta?: number;
				scenePatches?: number;
				events?: number;
			},
			[]
		>((done) => {
			void (async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				if (!editor) throw new Error("production editor missing");
				const main = editor.scenes.getScenes().find((scene) => scene.isMain);
				if (!main) throw new Error("main scene missing");
				const source = await editor.scenes.insertScene({
					scene: {
						...structuredClone(main),
						id: "native-params-source",
						name: "Native params source",
						isMain: false,
					},
				});
				const clip = main.tracks.main.elements[0];
				if (!clip) throw new Error("main clip missing");
				await editor.scenes.switchToScene({ sceneId: main.id });
				await editor.timeline.insertElement({
					placement: { mode: "explicit", trackId: main.tracks.main.id },
					element: {
						type: "template-clip",
						name: source.name,
						templateId: source.id,
						templateScene: structuredClone(source),
						templateMeta: {
							name: source.name,
							thumbnail: "",
							editableTexts: [],
							replaceableMedia: [],
						},
						textOverrides: {},
						mediaOverrides: {},
						startTime: clip.startTime,
						duration: clip.duration,
						trimStart: clip.trimStart,
						trimEnd: clip.trimEnd,
						params: {},
					},
				});
				await editor.scenes.switchToScene({ sceneId: source.id });
				const sourceClip = source.tracks.main.elements[0];
				if (!sourceClip) throw new Error("source clip missing");
				const session = editor.getHeadlessSession();
				if (!session) throw new Error("production Session missing");
				const before = await session.snapshot();
				let events = 0;
				let scenePatches = 0;
				const sub = session.subscribe((event) => {
					if (event.type === "project-patched") {
						events++;
						scenePatches += event.patch.ops.filter((op) =>
							/^\/scenes\/\d+\/payload$/.test(op.path),
						).length;
					}
				});
				await editor.timeline.updateElements({
					updates: [
						{
							trackId: source.tracks.main.id,
							elementId: sourceClip.id,
							patch: { params: { opacity: 0.44 } },
						},
					],
				});
				sub.unsubscribe();
				const after = await session.snapshot();
				const updatedSource = editor.scenes
					.getScenes()
					.find((scene) => scene.id === source.id);
				const updatedMain = editor.scenes
					.getScenes()
					.find((scene) => scene.isMain);
				const linked = updatedMain?.tracks.main.elements.find(
					(element) =>
						element.type === "template-clip" &&
						element.templateId === source.id,
				);
				if (!updatedSource || !linked || linked.type !== "template-clip")
					throw new Error("linked propagation missing");
				const propagated =
					JSON.stringify(linked.templateScene) ===
					JSON.stringify(updatedSource);
				await editor.command.undo();
				const undone = await session.snapshot();
				await editor.command.redo();
				const redone = await session.snapshot();
				await editor.save.flush();
				done({
					before: JSON.stringify(before.scenes),
					after: JSON.stringify(after.scenes),
					undone: JSON.stringify(undone.scenes),
					redone: JSON.stringify(redone.scenes),
					propagated,
					revisionDelta: after.revision.counter - before.revision.counter,
					scenePatches,
					events,
				});
			})().catch((error) => done({ failure: String(error) }));
		});
		if (result.failure) throw new Error(result.failure);
		expect(result.propagated).toBe(true);
		expect(result.revisionDelta).toBe(1);
		expect(result.scenePatches).toBe(2);
		expect(result.events).toBe(1);
		expect(result.undone).toBe(result.before);
		expect(result.redone).toBe(result.after);
		await browser.refresh();
		await $('[data-testid="timeline-element"]').waitForExist({
			timeout: 30_000,
		});
		const reopened = await browser.executeAsync<
			string | { failure: string },
			[]
		>((done) => {
			void (async () => {
				const session = (
					window as EditorWindow
				).__rimecutEditor?.getHeadlessSession();
				if (!session) throw new Error("reopened Session missing");
				done(JSON.stringify((await session.snapshot()).scenes));
			})().catch((error) => done({ failure: String(error) }));
		});
		if (typeof reopened !== "string") throw new Error(reopened.failure);
		const contents = (encoded: string) =>
			(
				JSON.parse(encoded) as Array<{
					sceneId: string;
					payload: Record<string, unknown>;
				}>
			).map((scene) => ({
				sceneId: scene.sceneId,
				payload: scene.payload.scenePayload ?? scene.payload,
			}));
		expect(contents(reopened)).toEqual(contents(result.after ?? "[]"));
		if (process.env.RIMECUT_E2E_RESULTS)
			await browser.saveScreenshot(
				join(
					process.env.RIMECUT_E2E_RESULTS,
					"native-params-linked-reopened.png",
				),
			);
	});
});
