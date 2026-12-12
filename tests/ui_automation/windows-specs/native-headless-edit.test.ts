import {
	installHeadlessStateDecoder,
	type HeadlessStateWindow,
} from "../helpers/headless-state";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
	ProjectDocument,
	SessionDescriptor,
	TimelineEditCommand,
	TimelineEditResult,
} from "@rimecut/api/headless";
import { clearAppState, createProjectAndOpenEditor } from "../helpers/editor";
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
	expectSettledWorkerEdit,
	readWorkerEdits,
} from "../helpers/worker-observer";

type InvokeWindow = Window & {
	__rimecutEditor?: EditorCore;
	__TAURI_INTERNALS__?: {
		invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
	};
};
type Evidence = {
	before: ProjectDocument;
	applied: TimelineEditResult;
	undone: TimelineEditResult;
	redone: TimelineEditResult;
};
type ProbeResult = Evidence | { error: string };
type RawTrimScene = {
	tracks: {
		main: { elements: Record<string, unknown>[] };
		overlay: { elements: Record<string, unknown>[] }[];
	};
};
type RawTrimPayload = { scenePayload: RawTrimScene };

function trimScene(document: ProjectDocument): RawTrimScene {
	// The repository-owned conformance fixture fixes this wrapped scene shape.
	const payload = document.scenes[0].payload as RawTrimPayload;
	return payload.scenePayload;
}
const fixture: {
	seed: ProjectDocument;
	steps: Array<{ command: TimelineEditCommand }>;
} = JSON.parse(
	readFileSync(
		new URL(
			"../../../packages/api/__tests__/fixtures/timeline-edit-conformance.golden.json",
			import.meta.url,
		),
		"utf8",
	),
);

describe("Native Headless production composition", () => {
	it("opens the DOM-created editor project in the real Rust Session host", async () => {
		await clearAppState();
		await createProjectAndOpenEditor();
		const projectId = new URL(await browser.getUrl()).pathname
			.split("/")
			.at(-1);
		await browser.waitUntil(
			async () => {
				const probe = await browser.executeAsync<
					SessionDescriptor[] | { error: string },
					[]
				>((done) => {
					const tauri = (window as InvokeWindow).__TAURI_INTERNALS__;
					if (!tauri) {
						done({ error: "Tauri IPC unavailable" });
						return;
					}
					tauri.invoke<SessionDescriptor[]>("headless_list_sessions").then(
						(sessions) => done(sessions),
						(error) => done({ error: String(error) }),
					);
				});
				if ("error" in probe) throw new Error(probe.error);
				return probe.some((session) => session.projectId === projectId);
			},
			{
				timeout: 30_000,
				timeoutMsg: "editor did not create its authoritative Rust Session",
			},
		);
		await $('[data-testid^="assets-tab-"]').waitForExist({ timeout: 30_000 });
	});

	it("executes typed edit, group, undo and redo through real Tauri IPC", async () => {
		const seed = structuredClone(fixture.seed);
		const source = trimScene(seed);
		source.tracks.main.elements[0].effects = [
			{
				id: "future-effect",
				type: "vendor.effect",
				enabled: true,
				params: {},
				vendor: { retained: null },
			},
		];
		source.tracks.main.elements[0].masks = [
			{ type: "vendor.mask", opaque: [true, null] },
		];
		source.tracks.overlay[0].elements.push({
			id: "future",
			type: "vendor.element",
			name: "Future",
			startTime: 0,
			duration: 120000,
			params: {},
			opaque: { retained: true },
		});
		const expected = structuredClone(source);
		expected.tracks.main.elements[0].duration = 180000;
		await installHeadlessStateDecoder();
		const evidence = await browser.executeAsync<
			ProbeResult,
			[ProjectDocument, TimelineEditCommand]
		>(
			(seed, command, done) => {
				const tauri = (window as InvokeWindow).__TAURI_INTERNALS__;
				if (!tauri) {
					done({ error: "Tauri IPC unavailable" });
					return;
				}
				const decode = (window as HeadlessStateWindow)
					.__rimecutDecodeHeadlessState;
				const invoke = async <T>(
					command: string,
					args?: Record<string, unknown>,
				): Promise<T> =>
					decode<T>(command, await tauri.invoke<unknown>(command, args));
				void (async () => {
					const descriptor = await invoke<SessionDescriptor>(
						"headless_open_session",
						{ options: { document: seed, userProviders: {} } },
					);
					const sessionId = descriptor.sessionId;
					let result: Evidence;
					try {
						const before = await invoke<ProjectDocument>("headless_snapshot", {
							sessionId,
						});
						await invoke<void>("headless_begin_edit_group", {
							sessionId,
							label: "native-ipc",
						});
						const applied = await invoke<TimelineEditResult>(
							"headless_execute_edit",
							{ sessionId, command },
						);
						await invoke<void>("headless_end_edit_group", { sessionId });
						const undone = await invoke<TimelineEditResult>(
							"headless_undo_edit",
							{ sessionId },
						);
						const redone = await invoke<TimelineEditResult>(
							"headless_redo_edit",
							{ sessionId },
						);
						result = { before, applied, undone, redone };
					} finally {
						await invoke<void>("headless_dispose", { sessionId });
					}
					done(result);
				})().catch((error) => done({ error: JSON.stringify(error) }));
			},
			seed,
			fixture.steps[0].command,
		);
		if ("error" in evidence) throw new Error(evidence.error);
		expect(evidence.applied.status).toBe("applied");
		expect(evidence.undone.status).toBe("applied");
		expect(evidence.redone.status).toBe("applied");
		if (
			evidence.applied.status !== "applied" ||
			evidence.undone.status !== "applied" ||
			evidence.redone.status !== "applied"
		)
			throw new Error("native edit/history failed");
		expect(trimScene(evidence.applied.document)).toEqual(expected);
		expect(evidence.undone.document.scenes).toEqual(evidence.before.scenes);
		expect(evidence.redone.document.scenes).toEqual(
			evidence.applied.document.scenes,
		);
		expect(evidence.undone.patch.ops.length).toBeGreaterThan(0);
		expect(evidence.redone.nextRevision.counter).toBe(
			evidence.before.revision.counter + 3,
		);
		if (process.env.RIMECUT_E2E_RESULTS)
			writeFileSync(
				join(process.env.RIMECUT_E2E_RESULTS, "native-headless-edit.json"),
				JSON.stringify(evidence, null, 2),
			);
	});

	it("moves an imported clip through the production manager and restores target selection with history", async () => {
		await prepareWindowsProject();
		await selectTimelineClip();
		const setupError = await browser.executeAsync<string | null, []>((done) => {
			const editor = (window as InvokeWindow).__rimecutEditor;
			const adapter = editor?.scenes.getHeadlessAdapter();
			if (!editor || !adapter) {
				done("production adapter missing");
				return;
			}
			adapter
				.executeTimelineEdit({
					kind: "timeline.add-track",
					commandId: `move-setup-${crypto.randomUUID()}`,
					expectedRevision: adapter.describeRevision(),
					sceneId: editor.scenes.getActiveScene().id,
					payload: {
						payloadVersion: 1,
						type: "video",
						trackId: "native-move-target",
					},
				})
				.then(
					(result) =>
						done(result.status === "applied" ? null : result.error.message),
					(error) => done(String(error)),
				);
		});
		if (setupError) throw new Error(setupError);
		await observeWorkerEdits();
		type State = {
			id: string;
			source: string;
			target: string;
			tracks: SceneTracks;
			sessionTracks: unknown;
			selected: ElementRef[];
		};
		const run = (action: "move" | "undo" | "redo" | "inspect") =>
			browser.executeAsync<State | { error: string }, [string]>(
				(action, done) => {
					void (async () => {
						const editor = (window as InvokeWindow).__rimecutEditor;
						if (!editor) throw new Error("EditorCore is not exposed");
						const scene = editor.scenes.getActiveScene();
						if (action === "move") {
							const clip = scene.tracks.main.elements[0];
							if (!clip) throw new Error("imported clip missing");
							const target = "native-move-target";
							editor.selection.setSelectedElements({
								elements: [
									{ trackId: scene.tracks.main.id, elementId: clip.id },
								],
							});
							await editor.timeline.moveElements({
								moves: [
									{
										sourceTrackId: scene.tracks.main.id,
										targetTrackId: target,
										elementId: clip.id,
										newStartTime: 60_000 as never,
									},
								],
							});
						} else if (action === "undo") await editor.command.undo();
						else if (action === "redo") await editor.command.redo();
						await editor.save.flush();
						const current = editor.scenes.getActiveScene();
						const session = editor.getHeadlessSession();
						if (!session) throw new Error("production Session missing");
						const snapshot = await session.snapshot();
						const payload = snapshot.scenes.find(
							(entry) => entry.sceneId === current.id,
						)?.payload;
						if (!payload || typeof payload !== "object")
							throw new Error("Session scene missing");
						const portable =
							"scenePayload" in payload ? payload.scenePayload : payload;
						if (
							!portable ||
							typeof portable !== "object" ||
							!("tracks" in portable)
						)
							throw new Error("Session tracks missing");
						const clip =
							current.tracks.main.elements[0] ??
							current.tracks.overlay.flatMap((track) => track.elements)[0];
						if (!clip) throw new Error("moved clip missing");
						done({
							id: clip.id,
							source: current.tracks.main.id,
							target: current.tracks.overlay[0]?.id ?? "",
							tracks: current.tracks,
							sessionTracks: portable.tracks,
							selected: editor.selection.getSelectedElements(),
						});
					})().catch((error) => done({ error: String(error) }));
				},
				action,
			);
		const before = (await readWorkerEdits()).length;
		const moved = await run("move");
		if ("error" in moved) throw new Error(moved.error);
		expect(moved.tracks.main.elements).toEqual([]);
		expect(moved.tracks.overlay[0]?.elements[0]).toMatchObject({
			id: moved.id,
			startTime: 60_000,
		});
		expect(moved.selected).toEqual([
			{ trackId: moved.target, elementId: moved.id },
		]);
		expect(moved.sessionTracks).toEqual(moved.tracks);
		await expectSettledWorkerEdit(before, "timeline.move");
		await $('[data-testid="timeline-element"]').waitForDisplayed();
		if (process.env.RIMECUT_E2E_RESULTS)
			await browser.saveScreenshot(
				join(process.env.RIMECUT_E2E_RESULTS, "native-move-selected.png"),
			);
		const undone = await run("undo");
		if ("error" in undone) throw new Error(undone.error);
		expect(undone.tracks.main.elements[0]).toMatchObject({
			id: moved.id,
			startTime: 0,
		});
		expect(undone.selected).toEqual([
			{ trackId: moved.source, elementId: moved.id },
		]);
		const redone = await run("redo");
		if ("error" in redone) throw new Error(redone.error);
		expect(redone.tracks).toEqual(moved.tracks);
		expect(redone.sessionTracks).toEqual(moved.sessionTracks);
		expect(redone.selected).toEqual(moved.selected);
		await browser.refresh();
		await $('[data-testid="timeline-element"]').waitForDisplayed({
			timeout: 30_000,
		});
		const reopened = await run("inspect");
		if ("error" in reopened) throw new Error(reopened.error);
		expect(reopened.tracks).toEqual(moved.tracks);
		expect(reopened.sessionTracks).toEqual(moved.sessionTracks);
	});
});
