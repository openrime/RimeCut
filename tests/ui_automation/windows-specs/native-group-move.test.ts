import { join } from "node:path";
import type { EditorCore } from "../../../apps/web/src/core";
import type {
	SceneTracks,
	ElementRef,
} from "../../../apps/web/src/lib/timeline";
import {
	prepareWindowsProject,
	selectTimelineClip,
} from "../helpers/windows-history";
import {
	observeWorkerEdits,
	readWorkerEdits,
	expectSettledWorkerEdit,
} from "../helpers/worker-observer";

type EditorWindow = Window & { __rimecutEditor?: EditorCore };
type State = {
	tracks: SceneTracks;
	sessionTracks: unknown;
	selected: ElementRef[];
	revision: number;
};

describe("Native atomic grouped move", () => {
	it("creates ordered tracks and moves two clips with one Worker commit, undo, redo and reopen", async () => {
		await prepareWindowsProject();
		await selectTimelineClip();
		const setup = await browser.executeAsync<State | { error: string }, []>(
			(done) => {
				void (async () => {
					const editor = (window as EditorWindow).__rimecutEditor;
					if (!editor) throw new Error("production editor missing");
					const track = editor.scenes.getActiveScene().tracks.main;
					await editor.timeline.duplicateElements({
						elements: [{ trackId: track.id, elementId: track.elements[0].id }],
					});
					const current = editor.scenes.getActiveScene();
					const selected = [
						current.tracks.main,
						...current.tracks.overlay,
						...current.tracks.audio,
					].flatMap((track) =>
						track.elements.map((element) => ({
							trackId: track.id,
							elementId: element.id,
						})),
					);
					editor.selection.setSelectedElements({ elements: selected });
					const snapshot = await editor.getHeadlessSession()!.snapshot();
					done({
						tracks: current.tracks,
						sessionTracks: null,
						selected,
						revision: snapshot.revision.counter,
					});
				})().catch((error) => done({ error: String(error) }));
			},
		);
		if ("error" in setup) throw new Error(setup.error);
		expect(setup.selected).toHaveLength(2);
		await observeWorkerEdits();
		const read = (action: "move" | "undo" | "redo" | "inspect" | "reject") =>
			browser.executeAsync<State | { error: string }, [string]>(
				(action, done) => {
					void (async () => {
						const editor = (window as EditorWindow).__rimecutEditor;
						if (!editor) throw new Error("production editor missing");
						if (action === "move") {
							const source = editor.selection.getSelectedElements();
							await editor.timeline.moveElements({
								createTracks: [
									{ id: "group-b", type: "video", index: 1 },
									{ id: "group-a", type: "video", index: 0 },
								],
								moves: source.map((entry, index) => ({
									sourceTrackId: entry.trackId,
									elementId: entry.elementId,
									targetTrackId: index === 0 ? "group-a" : "group-b",
									newStartTime: (index * 60_000) as never,
								})),
							});
						} else if (action === "undo") await editor.command.undo();
						else if (action === "redo") await editor.command.redo();
						else if (action === "reject") {
							const source = editor.scenes.getActiveScene().tracks.overlay;
							let rejected = false;
							try {
								await editor.timeline.moveElements({
									createTracks: [{ id: "rollback", type: "video", index: 0 }],
									moves: source.map((track, index) => ({
										sourceTrackId: track.id,
										elementId: track.elements[0].id,
										targetTrackId: index === 0 ? "rollback" : "missing",
										newStartTime: 0 as never,
									})),
								});
							} catch {
								rejected = true;
							}
							if (!rejected)
								throw new Error("invalid group move unexpectedly applied");
						}
						await editor.save.flush();
						const current = editor.scenes.getActiveScene();
						const snapshot = await editor.getHeadlessSession()!.snapshot();
						const payload = snapshot.scenes.find(
							(entry) => entry.sceneId === current.id,
						)?.payload;
						if (!payload || typeof payload !== "object")
							throw new Error("session scene missing");
						const scene =
							"scenePayload" in payload ? payload.scenePayload : payload;
						if (!scene || typeof scene !== "object" || !("tracks" in scene))
							throw new Error("session tracks missing");
						done({
							tracks: current.tracks,
							sessionTracks: scene.tracks,
							selected: editor.selection.getSelectedElements(),
							revision: snapshot.revision.counter,
						});
					})().catch((error) => done({ error: String(error) }));
				},
				action,
			);
		const start = (await readWorkerEdits()).length;
		const moved = await read("move");
		if ("error" in moved) throw new Error(moved.error);
		expect(moved.revision).toBe(setup.revision + 1);
		expect(moved.tracks.main.elements).toEqual([]);
		expect(moved.tracks.overlay.map((track) => track.id)).toEqual([
			"group-a",
			"group-b",
		]);
		expect(moved.tracks.overlay[0].elements[0]).toMatchObject({
			id: setup.selected[0].elementId,
			startTime: 0,
		});
		expect(moved.tracks.overlay[1].elements[0]).toMatchObject({
			id: setup.selected[1].elementId,
			startTime: 60_000,
		});
		expect(moved.selected).toEqual(
			setup.selected.map((entry, index) => ({
				...entry,
				trackId: index === 0 ? "group-a" : "group-b",
			})),
		);
		expect(moved.sessionTracks).toEqual(moved.tracks);
		await expectSettledWorkerEdit(start, "timeline.batch");
		const undone = await read("undo");
		if ("error" in undone) throw new Error(undone.error);
		expect(undone.tracks).toEqual(setup.tracks);
		expect(undone.selected).toEqual(setup.selected);
		const redone = await read("redo");
		if ("error" in redone) throw new Error(redone.error);
		expect(redone.tracks).toEqual(moved.tracks);
		expect(redone.selected).toEqual(moved.selected);
		const rejected = await read("reject");
		if ("error" in rejected) throw new Error(rejected.error);
		expect(rejected).toEqual(redone);
		await $('[data-testid="timeline-element"]').waitForDisplayed();
		if (process.env.RIMECUT_E2E_RESULTS)
			await browser.saveScreenshot(
				join(process.env.RIMECUT_E2E_RESULTS, "native-group-move.png"),
			);
		await browser.refresh();
		await $('[data-testid="timeline-element"]').waitForDisplayed({
			timeout: 30_000,
		});
		const reopened = await read("inspect");
		if ("error" in reopened) throw new Error(reopened.error);
		expect(reopened.tracks).toEqual(moved.tracks);
		expect(reopened.sessionTracks).toEqual(moved.sessionTracks);
	});
});
