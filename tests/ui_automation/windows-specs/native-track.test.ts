import { join } from "node:path";
import { parseTimelineEditCommand } from "@rimecut/api/headless";
import type { EditorCore } from "../../../apps/web/src/core";
import type { EditorSelectionSnapshot } from "../../../apps/web/src/lib/selection/editor-selection";
import type {
	SceneTracks,
	TimelineTrack,
	TrackType,
} from "../../../apps/web/src/lib/timeline";
import type { MediaTime } from "../../../apps/web/src/lib/wasm";
import { prepareWindowsProject } from "../helpers/windows-history";
import { readPreviewCenterPixel } from "../helpers/windows-preview";
import {
	expectSettledWorkerEdit,
	observeWorkerEdits,
	readWorkerEdits,
} from "../helpers/worker-observer";

type EditorWindow = Window & { __rimecutEditor?: EditorCore };
type State = {
	tracks: SceneTracks;
	selection: EditorSelectionSnapshot;
	revision: number;
	historyLength: number;
	redoLength: number;
};

function allTracks(tracks: SceneTracks): TimelineTrack[] {
	return [...tracks.overlay, tracks.main, ...tracks.audio];
}

async function state(): Promise<State> {
	const result = await browser.executeAsync<State | { error: string }, []>(
		(done) => {
			void (async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				if (!editor) throw new Error("production editor missing");
				await editor.save.flush();
				const scene = editor.scenes.getActiveScene();
				const session = editor.getHeadlessSession();
				if (!session) throw new Error("production Session missing");
				const snapshot = await session.snapshot();
				const payload = snapshot.scenes.find(
					(entry) => entry.sceneId === scene.id,
				)?.payload;
				const sessionScene =
					payload && typeof payload === "object" && "scenePayload" in payload
						? payload.scenePayload
						: payload;
				if (
					!sessionScene ||
					typeof sessionScene !== "object" ||
					!("tracks" in sessionScene)
				)
					throw new Error("Session tracks missing");
				if (
					JSON.stringify(sessionScene.tracks) !== JSON.stringify(scene.tracks)
				)
					throw new Error("UI tracks differ from Session snapshot");
				done({
					tracks: scene.tracks,
					selection: editor.selection.getSnapshot(),
					revision: snapshot.revision.counter,
					historyLength: editor.command.getHistoryEntries().length,
					redoLength: editor.command.getRedoEntries().length,
				});
			})().catch((error) => done({ error: String(error) }));
		},
	);
	if ("error" in result) throw new Error(result.error);
	return result;
}

async function commandsSince(start: number) {
	return (await readWorkerEdits())
		.slice(start)
		.filter(
			(entry) =>
				entry.direction === "request" && entry.method === "executeEdit",
		)
		.map((entry) => {
			if (
				!entry.payload ||
				typeof entry.payload !== "object" ||
				!("command" in entry.payload)
			)
				throw new Error("Worker edit payload missing command");
			const command = parseTimelineEditCommand(entry.payload.command);
			if (!command) throw new Error("Worker received an untyped track command");
			return command;
		});
}

async function expectNoCoarseApply(start: number): Promise<void> {
	for (const entry of (await readWorkerEdits()).slice(start)) {
		if (entry.direction !== "request" || entry.method !== "apply") continue;
		if (
			!entry.payload ||
			typeof entry.payload !== "object" ||
			!("command" in entry.payload)
		)
			throw new Error("Worker apply payload missing command");
		const command = entry.payload.command;
		if (!command || typeof command !== "object" || !("kind" in command))
			throw new Error("Worker apply command missing kind");
		expect(command.kind).not.toBe("project.upsert-scene");
		expect(command.kind).not.toBe("project.commit-timeline");
	}
}

async function saveScreenshotAfterPreviewOrTimeline(
	name: string,
): Promise<void> {
	if (!process.env.RIMECUT_E2E_RESULTS) return;
	let previewReady = false;
	await browser
		.waitUntil(
			async () => {
				try {
					const readback = await readPreviewCenterPixel();
					previewReady =
						readback.pixel[3] > 0 &&
						readback.pixel.slice(0, 3).some((channel) => channel > 8);
				} catch {
					previewReady = false;
				}
				return previewReady;
			},
			{ timeout: 5_000, interval: 250 },
		)
		.catch(() => undefined);
	if (previewReady) {
		await browser.saveScreenshot(join(process.env.RIMECUT_E2E_RESULTS, name));
	} else {
		await $('section[aria-label="Timeline"]').saveScreenshot(
			join(
				process.env.RIMECUT_E2E_RESULTS,
				name.replace(".png", "-timeline-only.png"),
			),
		);
	}
}

describe("Native production track lifecycle", () => {
	it("adds every track type through the production manager with Rust defaults, preserves empty tracks, and rejects an invalid state edit without mutation", async () => {
		await prepareWindowsProject();
		await observeWorkerEdits();
		const beforeAdds = await state();
		const start = (await readWorkerEdits()).length;
		const added = await browser.executeAsync<
			{ ids?: Record<TrackType, string>; rejection?: string },
			[]
		>((done) => {
			void (async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				if (!editor) throw new Error("production editor missing");
				const ids = {} as Record<TrackType, string>;
				for (const type of [
					"video",
					"audio",
					"text",
					"graphic",
					"effect",
				] as const)
					ids[type] = await editor.timeline.addTrack({ type });
				done({ ids });
			})().catch((error) => done({ rejection: String(error) }));
		});
		if (added.rejection || !added.ids)
			throw new Error(added.rejection ?? "track IDs missing");
		const addedIds = added.ids;
		await browser.waitUntil(
			async () => (await commandsSince(start)).length === 5,
			{ timeout: 30_000 },
		);
		const commands = await commandsSince(start);
		expect(commands.map((command) => command.kind)).toEqual(
			Array(5).fill("timeline.add-track"),
		);
		for (const type of [
			"video",
			"audio",
			"text",
			"graphic",
			"effect",
		] as const) {
			const command = commands.find(
				(candidate) =>
					candidate.kind === "timeline.add-track" &&
					candidate.payload.type === type,
			);
			if (!command || command.kind !== "timeline.add-track")
				throw new Error(`missing ${type} add-track wire command`);
			expect(command.payload).toMatchObject({
				payloadVersion: 1,
				trackId: addedIds[type],
				type,
				placement: "default",
			});
		}
		await expectNoCoarseApply(start);
		expect(new Set(Object.values(addedIds)).size).toBe(5);
		const populated = await state();
		expect(populated.tracks.overlay.map((track) => track.id)).toEqual([
			addedIds.effect,
			addedIds.video,
			addedIds.text,
			addedIds.graphic,
		]);
		expect(populated.tracks.audio.map((track) => track.id)).toEqual([
			addedIds.audio,
		]);
		const defaults: Record<TrackType, Record<string, unknown>> = {
			video: { name: "Video track", muted: false, hidden: false },
			audio: { name: "Audio track", muted: false },
			text: { name: "Text track", hidden: false },
			graphic: { name: "Graphic track", hidden: false },
			effect: { name: "Effect track", hidden: false },
		};
		for (const type of [
			"video",
			"audio",
			"text",
			"graphic",
			"effect",
		] as const) {
			const track = allTracks(populated.tracks).find(
				(candidate) => candidate.id === addedIds[type],
			);
			expect(track).toMatchObject({
				id: addedIds[type],
				type,
				elements: [],
				...defaults[type],
			});
			if (type === "audio") expect(track).not.toHaveProperty("hidden");
			if (type !== "video" && type !== "audio")
				expect(track).not.toHaveProperty("muted");
		}
		expect(populated.revision).toBe(beforeAdds.revision + 5);
		expect(populated.historyLength).toBe(beforeAdds.historyLength + 5);

		const invalid = await browser.executeAsync<
			{ status?: string; unchanged?: boolean; failure?: string },
			[]
		>((done) => {
			void (async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				if (!editor) throw new Error("production editor missing");
				const session = editor.getHeadlessSession();
				if (!session) throw new Error("production Session missing");
				const before = await session.snapshot();
				const scene = editor.scenes.getActiveScene();
				const unsupported = scene.tracks.overlay.find(
					(track) => track.type === "text",
				);
				if (!unsupported) throw new Error("created text track missing");
				const outcome = await session.executeEdit({
					kind: "timeline.set-track-state",
					commandId: `native-invalid-track-state-${before.revision.counter}`,
					expectedRevision: before.revision.counter,
					sceneId: scene.id,
					payload: {
						payloadVersion: 1,
						trackId: unsupported.id,
						muted: true,
					},
				});
				const after = await session.snapshot();
				done({
					status: outcome.status,
					unchanged: JSON.stringify(before) === JSON.stringify(after),
				});
			})().catch((error) => done({ failure: String(error) }));
		});
		if (invalid.failure) throw new Error(invalid.failure);
		expect(invalid).toEqual({ status: "failed", unchanged: true });

		const noops = await browser.executeAsync<{ error?: string }, []>((done) => {
			void (async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				if (!editor) throw new Error("production editor missing");
				const main = editor.scenes.getActiveScene().tracks.main.id;
				await editor.timeline.removeTrack({ trackId: main });
				await editor.timeline.removeTrack({ trackId: "missing-native-track" });
				done({});
			})().catch((error) => done({ error: String(error) }));
		});
		if (noops.error) throw new Error(noops.error);
		const afterNoops = await state();
		// No structural edit requesting pruneEmptyTracks runs in this case: explicit
		// empty tracks must survive rejected edits, manager no-ops, save and reopen.
		expect(afterNoops).toEqual(populated);
		await browser.refresh();
		await $('[data-testid="timeline-element"]').waitForDisplayed({
			timeout: 30_000,
		});
		expect((await state()).tracks).toEqual(populated.tracks);
	});

	it("uses actual track-row controls, serializes paired toggles, and removes a populated overlay with selection history restored", async () => {
		await prepareWindowsProject();
		const setup = await browser.executeAsync<
			{ trackId?: string; selectedElementId?: string; error?: string },
			[]
		>((done) => {
			void (async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				if (!editor) throw new Error("production editor missing");
				const main = editor.scenes.getActiveScene().tracks.main;
				const original = main.elements[0];
				if (!original) throw new Error("real imported timeline clip missing");
				const copies = await editor.timeline.duplicateElements({
					elements: [{ trackId: main.id, elementId: original.id }],
				});
				const copy = copies[0];
				if (!copy) throw new Error("duplicate manager did not return a clip");
				const trackId = await editor.timeline.addTrack({ type: "video" });
				await editor.timeline.moveElements({
					moves: [
						{
							sourceTrackId: copy.trackId,
							elementId: copy.elementId,
							targetTrackId: trackId,
							newStartTime: 120_000 as MediaTime,
						},
					],
				});
				editor.selection.setSelectedElements({
					elements: [{ trackId, elementId: copy.elementId }],
				});
				done({ trackId, selectedElementId: copy.elementId });
			})().catch((error) => done({ error: String(error) }));
		});
		if (setup.error || !setup.trackId || !setup.selectedElementId)
			throw new Error(
				setup.error ?? "populated overlay setup missing identity",
			);
		const before = await state();
		expect(before.tracks.overlay.map((track) => track.id)).toEqual([
			setup.trackId,
		]);
		expect(before.selection.selectedElements).toEqual([
			{ trackId: setup.trackId, elementId: setup.selectedElementId },
		]);
		expect(
			before.tracks.overlay.find((track) => track.id === setup.trackId)
				?.elements,
		).toHaveLength(1);

		await observeWorkerEdits();
		const toggleStart = (await readWorkerEdits()).length;
		const clicked = await browser.execute((trackId) => {
			const mute = Array.from(
				document.querySelectorAll<HTMLButtonElement>(
					'button[aria-label="Mute track"]',
				),
			)[0];
			const hide = Array.from(
				document.querySelectorAll<HTMLButtonElement>(
					'button[aria-label="Hide track"]',
				),
			)[0];
			if (!mute || !hide)
				throw new Error("native track-row mute/hide controls are unavailable");
			mute.click();
			mute.click();
			hide.click();
			hide.click();
			return trackId;
		}, setup.trackId);
		expect(clicked).toBe(setup.trackId);
		// Synchronous DOM clicks exercise the production row handlers, not native
		// pointer targeting; the sole overlay precedes the main row in source order.
		await browser.waitUntil(
			async () => (await commandsSince(toggleStart)).length === 4,
			{ timeout: 30_000 },
		);
		const toggles = await commandsSince(toggleStart);
		expect(toggles.map((command) => command.kind)).toEqual([
			"timeline.set-track-state",
			"timeline.set-track-state",
			"timeline.set-track-state",
			"timeline.set-track-state",
		]);
		expect(toggles.map((command) => command.payload)).toEqual([
			{ payloadVersion: 1, trackId: setup.trackId, muted: true },
			{ payloadVersion: 1, trackId: setup.trackId, muted: false },
			{ payloadVersion: 1, trackId: setup.trackId, hidden: true },
			{ payloadVersion: 1, trackId: setup.trackId, hidden: false },
		]);
		await expectNoCoarseApply(toggleStart);
		const afterToggles = await state();
		expect(
			allTracks(afterToggles.tracks).find(
				(track) => track.id === setup.trackId,
			),
		).toMatchObject({ muted: false, hidden: false });
		expect(afterToggles.tracks).toEqual(before.tracks);
		expect(afterToggles.revision).toBe(before.revision + 4);
		expect(afterToggles.historyLength).toBe(before.historyLength + 4);

		const removeStart = (await readWorkerEdits()).length;
		await browser
			.executeAsync<{ error?: string }, [string]>((trackId, done) => {
				void (async () => {
					const editor = (window as EditorWindow).__rimecutEditor;
					if (!editor) throw new Error("production editor missing");
					await editor.timeline.removeTrack({ trackId });
					done({});
				})().catch((error) => done({ error: String(error) }));
			}, setup.trackId)
			.then((result) => {
				if (result.error) throw new Error(result.error);
			});
		await expectSettledWorkerEdit(removeStart, "timeline.remove-track");
		const [remove] = await commandsSince(removeStart);
		if (!remove || remove.kind !== "timeline.remove-track")
			throw new Error("remove track did not reach the Worker");
		expect(remove.payload).toEqual({
			payloadVersion: 1,
			trackId: setup.trackId,
		});
		const removed = await state();
		expect(allTracks(removed.tracks).map((track) => track.id)).not.toContain(
			setup.trackId,
		);
		expect(removed.selection.selectedElements).toEqual([]);
		expect(removed.revision).toBe(afterToggles.revision + 1);
		expect(removed.historyLength).toBe(afterToggles.historyLength + 1);

		await browser.keys(["Control", "z"]);
		await browser.waitUntil(
			async () => (await state()).revision > removed.revision,
			{ timeout: 30_000 },
		);
		const undone = await state();
		expect(undone.tracks).toEqual(afterToggles.tracks);
		expect(undone.selection).toEqual(before.selection);
		await browser.keys(["Control", "Shift", "z"]);
		await browser.waitUntil(
			async () => (await state()).revision > undone.revision,
			{ timeout: 30_000 },
		);
		const redone = await state();
		expect(redone.tracks).toEqual(removed.tracks);
		expect(redone.selection).toEqual(removed.selection);
		await saveScreenshotAfterPreviewOrTimeline("native-track-lifecycle.png");
		await browser.refresh();
		await $('[data-testid="timeline-element"]').waitForDisplayed({
			timeout: 30_000,
		});
		const reopened = await state();
		expect(reopened.tracks).toEqual(removed.tracks);
		expect(reopened.selection).toEqual(removed.selection);
	});
});
