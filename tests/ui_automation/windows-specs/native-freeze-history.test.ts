import { join } from "node:path";
import { expect } from "@wdio/globals";
import { MEDIA_IMPORT_BUTTON_SELECTOR } from "../helpers/editor";
import type { ProjectDocument } from "@rimecut/api/headless";
import type { EditorCore } from "../../../apps/web/src/core";
import type {
	SceneTracks,
	TimelineElement,
	TimelineTrack,
} from "../../../apps/web/src/lib/timeline";
import {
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
type SourceEvidence = {
	kind: string;
	path?: string;
	bytes?: { length: number; sha256: string };
};
type MediaSnapshot = {
	id: string;
	name: string;
	type: string;
	size: number;
	lastModified: number;
	width?: number;
	height?: number;
	duration?: number;
	fps?: number;
	hasAudio?: boolean;
	source: SourceEvidence;
};
type State = {
	document: ProjectDocument;
	tracks: SceneTracks;
	rawTracks: unknown;
	assets: MediaSnapshot[];
	libraryIds: string[];
	timelineCount: number;
	selected: unknown;
	revision: number;
	historyLength: number;
	redoLength: number;
};

type TransactionOperation = {
	op?: unknown;
	media?: unknown;
	sceneId?: unknown;
	operations?: unknown;
};

function withoutRevision(
	document: ProjectDocument,
): Omit<ProjectDocument, "revision"> {
	const { revision: _revision, ...value } = structuredClone(document);
	return value;
}

function allTracks(tracks: SceneTracks): TimelineTrack[] {
	return [tracks.main, ...tracks.overlay, ...tracks.audio];
}

function elementById(tracks: SceneTracks, id: string): TimelineElement {
	for (const track of allTracks(tracks)) {
		const element = track.elements.find((candidate) => candidate.id === id);
		if (element) return element;
	}
	throw new Error(`timeline element ${id} missing`);
}

async function state(): Promise<State> {
	const value = await browser.executeAsync<State | { failure: string }, []>(
		(done) => {
			void (async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				const session = editor?.getHeadlessSession();
				if (!editor || !session)
					throw new Error("production editor Session unavailable");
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
					throw new Error("canonical Session scene tracks missing");
				const assets = [] as MediaSnapshot[];
				for (const asset of editor.media.getAssets()) {
					const source = asset.source;
					if (
						!source ||
						typeof source !== "object" ||
						!("kind" in source) ||
						typeof source.kind !== "string"
					)
						throw new Error("media source descriptor missing");
					const evidence: SourceEvidence = {
						kind: source.kind,
						...("path" in source && typeof source.path === "string"
							? { path: source.path }
							: {}),
					};
					if (
						source &&
						typeof source === "object" &&
						"kind" in source &&
						source.kind === "file" &&
						"file" in source &&
						source.file instanceof Blob
					) {
						const bytes = new Uint8Array(await source.file.arrayBuffer());
						const digest = await crypto.subtle.digest("SHA-256", bytes);
						evidence.bytes = {
							length: bytes.byteLength,
							sha256: Array.from(new Uint8Array(digest), (byte) =>
								byte.toString(16).padStart(2, "0"),
							).join(""),
						};
					}
					assets.push({
						id: asset.id,
						name: asset.name,
						type: asset.type,
						size: asset.size,
						lastModified: asset.lastModified,
						...(asset.width === undefined ? {} : { width: asset.width }),
						...(asset.height === undefined ? {} : { height: asset.height }),
						...(asset.duration === undefined
							? {}
							: { duration: asset.duration }),
						...(asset.fps === undefined ? {} : { fps: asset.fps }),
						...(asset.hasAudio === undefined
							? {}
							: { hasAudio: asset.hasAudio }),
						source: evidence,
					});
				}
				done({
					document: snapshot,
					tracks: structuredClone(scene.tracks),
					rawTracks: structuredClone(stored.tracks),
					assets,
					libraryIds: Array.from(
						window.document.querySelectorAll<HTMLElement>(
							'[data-testid^="media-item-"]',
						),
						(element) =>
							element.dataset.testid?.slice("media-item-".length) ?? "",
					).sort(),
					timelineCount: window.document.querySelectorAll(
						'[data-testid="timeline-element"]',
					).length,
					selected: structuredClone(editor.selection.getSelectedElements()),
					revision: snapshot.revision.counter,
					historyLength: editor.command.getHistoryEntries().length,
					redoLength: editor.command.getRedoEntries().length,
				});
			})().catch((error) => done({ failure: String(error) }));
		},
	);
	if ("failure" in value) throw new Error(value.failure);
	expect(value.rawTracks).toEqual(value.tracks);
	expect(value.libraryIds).toEqual(
		value.assets.map((asset) => asset.id).sort(),
	);
	return value;
}

async function freezeTransactionSince(
	start: number,
): Promise<TransactionOperation[]> {
	await browser.waitUntil(
		async () =>
			(await readWorkerEdits())
				.slice(start)
				.some(
					(entry) => entry.direction === "response" && entry.method === "apply",
				),
		{ timeout: 30_000, timeoutMsg: "freeze transaction did not settle" },
	);
	const trace = (await readWorkerEdits()).slice(start);
	const applies = trace.filter(
		(entry) => entry.direction === "request" && entry.method === "apply",
	);
	expect(applies).toHaveLength(1);
	const payload = applies[0]?.payload;
	if (!payload || typeof payload !== "object" || !("command" in payload))
		throw new Error("freeze transaction envelope missing");
	const command = payload.command;
	if (
		!command ||
		typeof command !== "object" ||
		!("kind" in command) ||
		!("payload" in command)
	)
		throw new Error("freeze transaction command missing");
	expect(command.kind).toBe("project.transaction");
	const body = command.payload;
	if (
		!body ||
		typeof body !== "object" ||
		!("payloadVersion" in body) ||
		!("history" in body) ||
		!("operations" in body) ||
		!Array.isArray(body.operations)
	)
		throw new Error("freeze transaction v2 payload missing");
	expect(body.payloadVersion).toBe(2);
	expect(body.history).toBe("record");
	expect(body.operations).toHaveLength(2);
	const operations = body.operations as TransactionOperation[];
	expect(operations.map((operation) => operation.op)).toEqual([
		"media.import",
		"scene.edit-timeline",
	]);
	const timeline = operations[1];
	if (!timeline || !Array.isArray(timeline.operations))
		throw new Error("freeze timeline operation list missing");
	expect(timeline.operations).toHaveLength(2);
	expect(
		(timeline.operations as Array<{ kind?: unknown }>).map(
			(operation) => operation.kind,
		),
	).toEqual(["timeline.add-track", "timeline.insert"]);
	return operations;
}

async function shortcutUndo(after: State): Promise<State> {
	await browser.keys("Escape");
	await browser.execute(() =>
		(document.activeElement as HTMLElement | null)?.blur(),
	);
	await browser.keys(["Control", "z"]);
	await browser.waitUntil(
		async () => (await state()).revision > after.revision,
		{ timeout: 30_000, timeoutMsg: "Ctrl+Z did not publish a revision" },
	);
	return state();
}

async function shortcutRedo(after: State): Promise<State> {
	await browser.keys(["Control", "Shift", "z"]);
	await browser.waitUntil(
		async () => (await state()).revision > after.revision,
		{ timeout: 30_000, timeoutMsg: "Ctrl+Shift+Z did not publish a revision" },
	);
	return state();
}

const PREVIEW_PIXEL_TOLERANCE = 16;
type PreviewPixel = [number, number, number, number];

async function previewCenterPixel(): Promise<PreviewPixel | null> {
	return browser.executeAsync<PreviewPixel | null, []>((done) => {
		void (async () => {
			const editor = (window as EditorWindow).__rimecutEditor;
			if (!editor?.renderer.getPreviewRenderTree()) return done(null);
			const frame = await editor.renderer.capturePreviewFrame();
			if (!frame.success) return done(null);
			const context = frame.canvas.getContext("2d");
			if (!context) return done(null);
			const pixel = context.getImageData(
				Math.floor(frame.canvas.width / 2),
				Math.floor(frame.canvas.height / 2),
				1,
				1,
			).data;
			done([pixel[0], pixel[1], pixel[2], pixel[3]]);
		})().catch(() => done(null));
	});
}

function matchesPreviewPixel(
	actual: PreviewPixel,
	expected: PreviewPixel,
): boolean {
	return expected.every((channel, index) =>
		index === 3
			? actual[index] === channel
			: Math.abs(actual[index] - channel) <= PREVIEW_PIXEL_TOLERANCE,
	);
}

function isRenderedPreviewPixel(
	pixel: PreviewPixel | null,
): pixel is PreviewPixel {
	return (
		pixel !== null &&
		pixel[3] === 255 &&
		Math.max(pixel[0], pixel[1], pixel[2]) > 64
	);
}

async function frozenPreviewPixel(): Promise<PreviewPixel> {
	let captured: PreviewPixel | undefined;
	await browser.waitUntil(
		async () => {
			const pixel = await previewCenterPixel();
			if (!isRenderedPreviewPixel(pixel)) return false;
			captured = pixel;
			return true;
		},
		{
			timeout: 30_000,
			timeoutMsg: "frozen freeze frame did not render fixture media pixels",
		},
	);
	if (!captured) throw new Error("frozen preview pixel was not captured");
	return captured;
}

async function capture(
	name: string,
	expectedPixel?: PreviewPixel,
): Promise<void> {
	if (expectedPixel) {
		await browser.waitUntil(
			async () => {
				const pixel = await previewCenterPixel();
				return pixel !== null && matchesPreviewPixel(pixel, expectedPixel);
			},
			{
				timeout: 30_000,
				timeoutMsg: `${name} did not render the persisted freeze frame pixel`,
			},
		);
	}
	if (process.env.RIMECUT_E2E_RESULTS)
		await browser.saveScreenshot(join(process.env.RIMECUT_E2E_RESULTS, name));
}

async function saveAndRefresh(): Promise<State> {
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
	const durable = await state();
	await browser.refresh();
	await $(MEDIA_IMPORT_BUTTON_SELECTOR).waitForDisplayed({
		timeout: 30_000,
	});
	return durable;
}

describe("Native freeze-frame history", () => {
	it("freezes through the toolbar as one media-plus-timeline transaction with exact undo, redo, and reopen state", async () => {
		await prepareWindowsProject();
		await selectTimelineClip();
		const before = await state();
		expect(before.assets).toHaveLength(1);
		expect(before.timelineCount).toBe(1);
		const sourceAsset = before.assets[0];
		if (!sourceAsset) throw new Error("prepared source asset missing");
		const sourceElement = before.tracks.main.elements.find(
			(element) => "mediaId" in element && element.mediaId === sourceAsset.id,
		);
		if (!sourceElement) throw new Error("prepared source clip missing");
		const sourceElementSnapshot = structuredClone(sourceElement);

		await observeWorkerEdits();
		const start = (await readWorkerEdits()).length;
		const freezeButton = await $('button[aria-label="Freeze frame"]');
		await freezeButton.waitForDisplayed({ timeout: 15_000 });
		expect(await freezeButton.isEnabled()).toBe(true);
		await freezeButton.click();
		const operations = await freezeTransactionSince(start);
		await browser.waitUntil(
			async () => (await $$('[data-testid="timeline-element"]')).length === 2,
			{
				timeout: 30_000,
				timeoutMsg: "freeze image did not appear in timeline",
			},
		);
		const frozen = await state();
		expect(frozen.revision).toBe(before.revision + 1);
		expect(frozen.historyLength).toBe(before.historyLength + 1);
		expect(frozen.redoLength).toBe(0);
		expect(frozen.timelineCount).toBe(before.timelineCount + 1);
		expect(frozen.libraryIds).toHaveLength(before.libraryIds.length + 1);
		const imageAsset = frozen.assets.find((asset) => asset.type === "image");
		if (!imageAsset) throw new Error("captured image asset missing");
		expect(imageAsset.size).toBeGreaterThan(0);
		expect(imageAsset.width).toBeGreaterThan(0);
		expect(imageAsset.height).toBeGreaterThan(0);
		if (imageAsset.source.bytes) {
			expect(imageAsset.source.bytes.length).toBe(imageAsset.size);
			expect(imageAsset.source.bytes.sha256).toMatch(/^[0-9a-f]{64}$/);
		}
		const image = allTracks(frozen.tracks)
			.flatMap((track) => track.elements)
			.find(
				(element) => "mediaId" in element && element.mediaId === imageAsset.id,
			);
		if (!image) throw new Error("captured image element missing");
		expect(image).toMatchObject({
			type: "image",
			mediaId: imageAsset.id,
			name: imageAsset.name,
			startTime: sourceElementSnapshot.startTime,
			duration: 5 * TICKS_PER_SECOND,
			trimStart: 0,
			trimEnd: 0,
			params: {},
		});
		expect(elementById(frozen.tracks, sourceElementSnapshot.id)).toEqual(
			sourceElementSnapshot,
		);
		expect(frozen.rawTracks).toEqual(frozen.tracks);
		const addedTrack = allTracks(frozen.tracks).find(
			(track) =>
				!allTracks(before.tracks).some((known) => known.id === track.id),
		);
		if (!addedTrack) throw new Error("freeze track missing");
		expect(addedTrack.type).toBe("video");
		expect(addedTrack.elements.map((element) => element.id)).toEqual([
			image.id,
		]);
		expect(frozen.selected).toContainEqual({
			trackId: addedTrack.id,
			elementId: image.id,
		});
		const importOperation = operations[0];
		if (!importOperation?.media || typeof importOperation.media !== "object")
			throw new Error("media.import descriptor missing");
		expect(importOperation.media).toMatchObject({
			mediaId: imageAsset.id,
			descriptorVersion: 1,
			metadata: {
				name: imageAsset.name,
				type: "image",
				size: imageAsset.size,
				lastModified: imageAsset.lastModified,
				width: imageAsset.width,
				height: imageAsset.height,
			},
		});
		const timelineOperation = operations[1];
		const typedOperations = timelineOperation.operations as Array<{
			kind: string;
			payload: Record<string, unknown>;
		}>;
		expect(typedOperations[0]?.payload.trackId).toBe(addedTrack.id);
		expect(typedOperations[1]?.payload.element).toMatchObject({
			id: image.id,
			mediaId: imageAsset.id,
		});
		const expectedPreviewPixel = await frozenPreviewPixel();
		await capture("native-freeze-history-frozen.png");

		const undone = await shortcutUndo(frozen);
		expect(undone.historyLength).toBe(before.historyLength);
		expect(undone.redoLength).toBe(1);
		expect(withoutRevision(undone.document)).toEqual(
			withoutRevision(before.document),
		);
		expect(undone.tracks).toEqual(before.tracks);
		expect(undone.rawTracks).toEqual(before.rawTracks);
		expect(undone.assets).toEqual(before.assets);
		expect(undone.libraryIds).toEqual(before.libraryIds);
		expect(undone.timelineCount).toBe(before.timelineCount);
		expect(undone.selected).toEqual(before.selected);
		await capture("native-freeze-history-undone.png");

		const redone = await shortcutRedo(undone);
		expect(redone.historyLength).toBe(frozen.historyLength);
		expect(redone.redoLength).toBe(0);
		expect(withoutRevision(redone.document)).toEqual(
			withoutRevision(frozen.document),
		);
		expect(redone.tracks).toEqual(frozen.tracks);
		expect(redone.rawTracks).toEqual(frozen.rawTracks);
		expect(redone.assets).toEqual(frozen.assets);
		expect(redone.libraryIds).toEqual(frozen.libraryIds);
		expect(redone.timelineCount).toBe(frozen.timelineCount);
		expect(redone.selected).toEqual(frozen.selected);
		await capture("native-freeze-history-redone.png");

		const durable = await saveAndRefresh();
		const reopened = await state();
		expect(reopened.historyLength).toBe(0);
		expect(reopened.redoLength).toBe(0);
		expect(withoutRevision(reopened.document)).toEqual(
			withoutRevision(durable.document),
		);
		expect(reopened.tracks).toEqual(frozen.tracks);
		expect(reopened.rawTracks).toEqual(frozen.rawTracks);
		expect(reopened.libraryIds).toEqual(frozen.libraryIds);
		expect(reopened.timelineCount).toBe(frozen.timelineCount);
		const reopenedImage = reopened.assets.find(
			(asset) => asset.id === imageAsset.id,
		);
		if (!reopenedImage) throw new Error("reopened image asset missing");
		expect(reopenedImage).toMatchObject({
			id: imageAsset.id,
			name: imageAsset.name,
			type: "image",
			size: imageAsset.size,
			width: imageAsset.width,
			height: imageAsset.height,
		});
		expect(["file", "app-container-path"]).toContain(reopenedImage.source.kind);
		if (reopenedImage.source.kind === "file") {
			expect(reopenedImage.source.bytes).toBeDefined();
			expect(reopenedImage.source.bytes?.length).toBe(reopenedImage.size);
			if (imageAsset.source.bytes)
				expect(reopenedImage.source.bytes?.sha256).toBe(
					imageAsset.source.bytes.sha256,
				);
		} else {
			expect(reopenedImage.source.path?.trim().length).toBeGreaterThan(0);
		}
		// The reopened source clip ends at one second while the freeze image spans
		// five, so a three-second playhead can only render the persisted image.
		await seekTimecode("00:00:03:00");
		await capture("native-freeze-history-reopened.png", expectedPreviewPixel);
	});
});
