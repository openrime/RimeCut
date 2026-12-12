import { join } from "node:path";
import {
	parseTimelineEditCommand,
	type TimelineEditCommand,
} from "@rimecut/api/headless";
import type { EditorCore } from "../../../apps/web/src/core";
import type { ScalarAnimationChannel } from "../../../apps/web/src/lib/animation/types";
import type {
	ElementRef,
	SceneTracks,
	VideoElement,
} from "../../../apps/web/src/lib/timeline";
import type { MediaTime } from "../../../apps/web/src/lib/wasm";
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
type RetainSide = "both" | "left" | "right";
type SplitState = {
	tracks: SceneTracks;
	sessionTracks: unknown;
	selected: ElementRef[];
	right: ElementRef[];
	revision: number;
};
type StateResult = SplitState | { error: string };

function timelineCommandFromWorkerPayload(value: unknown): TimelineEditCommand {
	if (!value || typeof value !== "object" || !("command" in value))
		throw new Error("Worker executeEdit payload missing command");
	const command = parseTimelineEditCommand(value.command);
	if (!command)
		throw new Error("Worker executeEdit payload has an invalid command");
	return command;
}

async function readState(
	action: "split" | "undo" | "redo" | "inspect" = "inspect",
	retainSide: RetainSide = "both",
): Promise<SplitState> {
	const result = await browser.executeAsync<
		StateResult,
		["split" | "undo" | "redo" | "inspect", RetainSide]
	>(
		(action, retainSide, done) => {
			void (async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				if (!editor) throw new Error("production editor missing");
				let right: ElementRef[] = [];
				if (action === "split") {
					right = await editor.timeline.splitElements({
						elements: editor.selection.getSelectedElements(),
						splitTime: 60_000 as MediaTime,
						retainSide,
					});
				} else if (action === "undo") await editor.command.undo();
				else if (action === "redo") await editor.command.redo();
				await editor.save.flush();
				const current = editor.scenes.getActiveScene();
				const session = editor.getHeadlessSession();
				if (!session) throw new Error("production Headless Session missing");
				const snapshot = await session.snapshot();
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
					right,
					revision: snapshot.revision.counter,
				});
			})().catch((error) => done({ error: String(error) }));
		},
		action,
		retainSide,
	);
	if ("error" in result) throw new Error(result.error);
	return result;
}

function clips(tracks: SceneTracks): VideoElement[] {
	return [tracks.main, ...tracks.overlay, ...tracks.audio].flatMap((track) =>
		track.elements.filter(
			(element): element is VideoElement => element.type === "video",
		),
	);
}

function clipAt(tracks: SceneTracks, reference: ElementRef): VideoElement {
	const track = [tracks.main, ...tracks.overlay, ...tracks.audio].find(
		(track) => track.id === reference.trackId,
	);
	const element = track?.elements.find(
		(element) => element.id === reference.elementId,
	);
	if (!element || element.type !== "video")
		throw new Error(
			`video missing at ${reference.trackId}/${reference.elementId}`,
		);
	return element;
}

function opacity(clip: VideoElement): ScalarAnimationChannel {
	const channel = clip.animations?.opacity;
	if (!channel || !("keys" in channel) || !Array.isArray(channel.keys))
		throw new Error(`opacity channel missing from ${clip.id}`);
	return channel as ScalarAnimationChannel;
}

async function prepareAnimatedClips(): Promise<SplitState> {
	await prepareWindowsProject();
	await selectTimelineClip();
	const setup = await browser.executeAsync<{ error?: string }, []>((done) => {
		void (async () => {
			const editor = (window as EditorWindow).__rimecutEditor;
			if (!editor) throw new Error("production editor missing");
			const main = editor.scenes.getActiveScene().tracks.main;
			const original = main.elements[0];
			if (!original || original.type !== "video")
				throw new Error("real imported video missing");
			const source: ElementRef = { trackId: main.id, elementId: original.id };
			const duplicates = await editor.timeline.duplicateElements({
				elements: [source],
			});
			if (duplicates.length !== 1)
				throw new Error("duplicate did not create one clip");
			// Duplicate placement owns the new track ID; never reuse the main ref.
			const elements = [source, ...duplicates];
			await editor.timeline.editAnimationIntents({
				edits: elements.flatMap((reference) =>
					[
						{ suffix: "start", time: 0, value: 0.2 },
						{ suffix: "end", time: 120_000, value: 0.8 },
					].flatMap(({ suffix, time, value }) => {
						const keyframeId = `${reference.elementId}-opacity-${suffix}`;
						return [
							{
								kind: "animation" as const,
								...reference,
								action: "upsert" as const,
								propertyPath: "opacity",
								keyframeId,
								time,
								value,
							},
							{
								kind: "animation" as const,
								...reference,
								action: "curve" as const,
								propertyPath: "opacity",
								componentKey: "value",
								keyframeId,
								patch: {
									segmentToNext: "linear" as const,
									tangentMode: "broken" as const,
								},
							},
						];
					}),
				),
			});
			editor.selection.setSelectedElements({ elements });
			await editor.save.flush();
			done({});
		})().catch((error) => done({ error: String(error) }));
	});
	if (setup.error) throw new Error(setup.error);
	const state = await readState();
	expect(state.selected).toHaveLength(2);
	expect(
		new Set(state.selected.map((reference) => reference.trackId)).size,
	).toBe(2);
	expect(clips(state.tracks)).toHaveLength(2);
	expect(state.sessionTracks).toEqual(state.tracks);
	for (const reference of state.selected) {
		const original = clipAt(state.tracks, reference);
		expect(original).toMatchObject({
			startTime: 0,
			duration: 120_000,
			trimStart: 0,
			trimEnd: 0,
			sourceDuration: 120_000,
		});
		expect(opacity(original).keys.map((key) => [key.time, key.value])).toEqual([
			[0, 0.2],
			[120_000, 0.8],
		]);
	}
	return state;
}

describe("Native production split", () => {
	for (const retainSide of ["both", "left", "right"] as const) {
		it(`splits two real animated clips at 60k retaining ${retainSide}, with atomic history and reopen`, async () => {
			const before = await prepareAnimatedClips();
			await observeWorkerEdits();
			const start = (await readWorkerEdits()).length;
			const split = await readState("split", retainSide);
			await expectSettledWorkerEdit(start, "timeline.batch");
			const requests = (await readWorkerEdits())
				.slice(start)
				.filter(
					(entry) =>
						entry.direction === "request" && entry.method === "executeEdit",
				);
			expect(requests).toHaveLength(1);
			const request = requests[0];
			if (!request) throw new Error("split executeEdit request missing");
			const command = timelineCommandFromWorkerPayload(request.payload);
			if (command.kind !== "timeline.batch")
				throw new Error("split did not use timeline.batch");
			expect(command.payload.operations).toHaveLength(2);
			const wireRight: ElementRef[] = [];
			for (const operation of command.payload.operations) {
				if (operation.kind !== "timeline.split")
					throw new Error("batch contained a non-split operation");
				const source = before.selected.find(
					(reference) => reference.elementId === operation.payload.elementId,
				);
				if (!source)
					throw new Error("split operation lost its source identity");
				expect(source.elementId).toHaveLength(36);
				expect(operation.payload).toMatchObject({
					sourceTrackId: source.trackId,
					splitAtTime: 60_000,
					retainSide,
				});
				const rightElementId = operation.payload.rightElementId;
				if (!rightElementId)
					throw new Error("split did not declare its right identity");
				expect(
					before.selected.map((reference) => reference.elementId),
				).not.toContain(rightElementId);
				expect(rightElementId).toHaveLength(36);
				wireRight.push({ trackId: source.trackId, elementId: rightElementId });
			}
			expect(
				new Set(wireRight.map((reference) => reference.elementId)).size,
			).toBe(2);
			expect(split.right).toEqual(retainSide === "left" ? [] : wireRight);
			expect(split.selected).toEqual(
				retainSide === "left" ? before.selected : wireRight,
			);
			expect(split.revision).toBe(before.revision + 1);
			expect(split.sessionTracks).toEqual(split.tracks);
			expect(clips(split.tracks)).toHaveLength(retainSide === "both" ? 4 : 2);
			if (process.env.RIMECUT_E2E_RESULTS)
				await browser.saveScreenshot(
					join(
						process.env.RIMECUT_E2E_RESULTS,
						`native-split-${retainSide}.png`,
					),
				);
			for (const source of before.selected) {
				const original = clipAt(before.tracks, source);
				const rightReference = wireRight.find(
					(reference) => reference.trackId === source.trackId,
				)!;
				if (retainSide !== "right") {
					const left = clipAt(split.tracks, source);
					expect(left).toMatchObject({
						id: source.elementId,
						mediaId: original.mediaId,
						startTime: 0,
						duration: 60_000,
						trimStart: 0,
						trimEnd: 60_000,
						sourceDuration: 120_000,
					});
					const keys = opacity(left).keys;
					expect(keys.map((key) => [key.time, key.value])).toEqual([
						[0, 0.2],
						[60_000, 0.5],
					]);
					expect(keys[0].id).toBe(opacity(original).keys[0].id);
					expect(keys[1].id).not.toBe(opacity(original).keys[1].id);
				} else
					expect(clips(split.tracks).map((clip) => clip.id)).not.toContain(
						source.elementId,
					);
				if (retainSide !== "left") {
					const right = clipAt(split.tracks, rightReference);
					expect(right).toMatchObject({
						id: rightReference.elementId,
						mediaId: original.mediaId,
						startTime: 60_000,
						duration: 60_000,
						trimStart: 60_000,
						trimEnd: 0,
						sourceDuration: 120_000,
					});
					const keys = opacity(right).keys;
					expect(keys.map((key) => [key.time, key.value])).toEqual([
						[0, 0.5],
						[60_000, 0.8],
					]);
					expect(keys[1].id).toBe(opacity(original).keys[1].id);
					expect(keys[0].id).not.toBe(opacity(original).keys[0].id);
				} else
					expect(clips(split.tracks).map((clip) => clip.id)).not.toContain(
						rightReference.elementId,
					);
			}
			const undone = await readState("undo");
			expect(undone.tracks).toEqual(before.tracks);
			expect(undone.sessionTracks).toEqual(before.tracks);
			expect(undone.selected).toEqual(before.selected);
			expect(undone.revision).toBe(split.revision + 1);
			const redone = await readState("redo");
			expect(redone.tracks).toEqual(split.tracks);
			expect(redone.sessionTracks).toEqual(split.tracks);
			expect(redone.selected).toEqual(split.selected);
			expect(redone.revision).toBe(undone.revision + 1);
			// readState flushes the real save queue before refresh; compare the
			// reopened authoritative fields and generated IDs, not just DOM counts.
			await browser.refresh();
			await $('[data-testid="timeline-element"]').waitForDisplayed({
				timeout: 30_000,
			});
			const reopened = await readState();
			expect(reopened.tracks).toEqual(split.tracks);
			expect(reopened.sessionTracks).toEqual(split.tracks);
		});
	}
});
