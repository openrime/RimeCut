import { join } from "node:path";
import { expect } from "@wdio/globals";
import type { ProjectDocument } from "@rimecut/api/headless";
import type { EditorCore } from "../../../apps/web/src/core";
import type { MediaAsset } from "../../../apps/web/src/lib/media/types";
import {
	importMedia,
	waitForMediaItem,
	MEDIA_IMPORT_BUTTON_SELECTOR,
} from "../helpers/editor";
import {
	prepareWindowsProject,
	WINDOWS_FIXTURE,
} from "../helpers/windows-history";
import {
	observeWorkerEdits,
	readWorkerEdits,
} from "../helpers/worker-observer";

type EditorWindow = Window & { __rimecutEditor?: EditorCore };
type TransactionOperation = {
	op?: unknown;
	media?: unknown;
	mediaIds?: unknown;
};
type State = {
	document: ProjectDocument;
	activeSceneId: string;
	rawTracks: unknown;
	assets: MediaAsset[];
	libraryIds: string[];
	timelineCount: number;
	selected: unknown;
	revision: number;
	historyLength: number;
	redoLength: number;
};

function withoutRevision(
	document: ProjectDocument,
): Omit<ProjectDocument, "revision"> {
	const { revision: _revision, ...value } = structuredClone(document);
	return value;
}

async function state(): Promise<State> {
	const result = await browser.executeAsync<State | { failure: string }, []>(
		(done) => {
			void (async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				const session = editor?.getHeadlessSession();
				if (!editor || !session)
					throw new Error("production editor Session unavailable");
				const snapshot = await session.snapshot();
				const activeSceneId = editor.scenes.getActiveScene().id;
				const scene = snapshot.scenes.find(
					(entry) => entry.sceneId === activeSceneId,
				);
				const payload = scene?.payload;
				const stored =
					payload && typeof payload === "object" && "scenePayload" in payload
						? payload.scenePayload
						: payload;
				if (!stored || typeof stored !== "object" || !("tracks" in stored))
					throw new Error("canonical Session scene tracks missing");
				// Derived posters complete outside editing history; retain every source field.
				const assets = editor.media
					.getAssets()
					.map(({ thumbnailUrl: _poster, ...asset }) => structuredClone(asset));
				const libraryIds = Array.from(
					window.document.querySelectorAll<HTMLElement>(
						'[data-testid^="media-item-"]',
					),
					(element) =>
						element.dataset.testid?.slice("media-item-".length) ?? "",
				).sort();
				done({
					document: snapshot,
					activeSceneId,
					rawTracks: structuredClone(stored.tracks),
					assets,
					libraryIds,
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
	if ("failure" in result) throw new Error(result.failure);
	assertCanonicalAndVisible(result);
	return result;
}

function assertCanonicalAndVisible(value: State): void {
	const assetIds = value.assets.map((asset) => asset.id).sort();
	const canonicalMediaIds = (value.document.media ?? [])
		.map((entry) => entry.mediaId)
		.sort();
	expect(value.document.currentSceneId).toBe(value.activeSceneId);
	expect(value.document.scenes.map((scene) => scene.sceneId)).toContain(
		value.activeSceneId,
	);
	expect(canonicalMediaIds).toEqual(assetIds);
	expect(value.libraryIds).toEqual(assetIds);
}

function expectRuntimeMedia(asset: MediaAsset): void {
	// This checks the actual retained source descriptor and metadata only. It
	// intentionally makes no decoded-pixel assertion.
	expect(asset.type).toBe("video");
	expect(asset.size).toBeGreaterThan(0);
	expect(asset.source.kind).toBe("app-container-path");
	if (asset.source.kind !== "app-container-path")
		throw new Error("native fixture did not retain an app-container source");
	expect(asset.source.path.trim().length).toBeGreaterThan(0);
	expect(asset.duration).toBeGreaterThan(0);
	expect(asset.width).toBeGreaterThan(0);
	expect(asset.height).toBeGreaterThan(0);
}

async function transactionSince(
	start: number,
	expectedOperation: "media.import" | "media.remove",
): Promise<TransactionOperation> {
	await browser.waitUntil(
		async () =>
			(await readWorkerEdits())
				.slice(start)
				.some(
					(entry) => entry.direction === "response" && entry.method === "apply",
				),
		{
			timeout: 30_000,
			timeoutMsg: `no ${expectedOperation} transaction response`,
		},
	);
	const requests = (await readWorkerEdits())
		.slice(start)
		.filter(
			(entry) => entry.direction === "request" && entry.method === "apply",
		);
	expect(requests).toHaveLength(1);
	const payload = requests[0]?.payload;
	if (!payload || typeof payload !== "object" || !("command" in payload))
		throw new Error("project transaction envelope missing");
	const command = payload.command;
	if (
		!command ||
		typeof command !== "object" ||
		!("kind" in command) ||
		!("payload" in command)
	)
		throw new Error("project transaction command missing");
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
		throw new Error("project transaction v2 operations missing");
	expect(body.payloadVersion).toBe(2);
	expect(body.history).toBe("record");
	expect(body.operations).toHaveLength(1);
	const operation = body.operations[0];
	if (!operation || typeof operation !== "object")
		throw new Error("project transaction operation missing");
	expect(operation.op).toBe(expectedOperation);
	return operation as TransactionOperation;
}

async function shortcutUndo(after: State): Promise<State> {
	await browser.keys("Escape");
	await browser.execute(() =>
		(document.activeElement as HTMLElement | null)?.blur(),
	);
	await browser.keys(["Control", "z"]);
	await browser.waitUntil(
		async () => (await state()).revision > after.revision,
		{
			timeout: 30_000,
			timeoutMsg: "Ctrl+Z did not publish a new Session revision",
		},
	);
	return state();
}

async function shortcutRedo(afterUndo: State): Promise<State> {
	await browser.keys(["Control", "Shift", "z"]);
	await browser.waitUntil(
		async () => (await state()).revision > afterUndo.revision,
		{
			timeout: 30_000,
			timeoutMsg: "Ctrl+Shift+Z did not publish a new Session revision",
		},
	);
	return state();
}

function expectRestored(before: State, restored: State): void {
	expect(withoutRevision(restored.document)).toEqual(
		withoutRevision(before.document),
	);
	expect(restored.rawTracks).toEqual(before.rawTracks);
	expect(restored.assets).toEqual(before.assets);
	expect(restored.libraryIds).toEqual(before.libraryIds);
	expect(restored.timelineCount).toBe(before.timelineCount);
	expect(restored.selected).toEqual(before.selected);
}

async function saveAndRefresh(): Promise<void> {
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
	await $(MEDIA_IMPORT_BUTTON_SELECTOR).waitForDisplayed({
		timeout: 30_000,
	});
}

async function capture(name: string): Promise<void> {
	if (process.env.RIMECUT_E2E_RESULTS)
		await browser.saveScreenshot(join(process.env.RIMECUT_E2E_RESULTS, name));
}

async function removeActualMediaItem(assetId: string): Promise<State> {
	const item = await $(`[data-testid="media-item-${assetId}"]`);
	await item.waitForDisplayed({ timeout: 30_000 });
	await item.click();
	await browser.waitUntil(
		async () => (await item.getAttribute("aria-selected")) === "true",
		{
			timeout: 15_000,
			timeoutMsg: "asset click did not select its library item",
		},
	);
	const before = await state();
	const remove = await $(
		'[data-testid="desktop-assets-panel"] button.text-destructive',
	);
	await remove.waitForDisplayed({ timeout: 15_000 });
	await remove.click();
	return before;
}

describe("Native media library history", () => {
	it("removes a selected asset through the library toolbar as one v2 transaction, restores its source and raw scene records, then keeps it inactive after reopen", async () => {
		await prepareWindowsProject();
		let before = await state();
		expect(before.assets).toHaveLength(1);
		expect(before.timelineCount).toBe(1);
		const asset = before.assets[0];
		if (!asset) throw new Error("prepared media asset missing");
		expect(asset.name).toBe(WINDOWS_FIXTURE);
		expectRuntimeMedia(asset);

		await observeWorkerEdits();
		const start = (await readWorkerEdits()).length;
		before = await removeActualMediaItem(asset.id);
		const operation = await transactionSince(start, "media.remove");
		expect(operation.mediaIds).toEqual([asset.id]);
		const removed = await state();
		expect(removed.revision).toBe(before.revision + 1);
		expect(removed.historyLength).toBe(before.historyLength + 1);
		expect(removed.redoLength).toBe(0);
		expect(removed.document.media).toEqual([]);
		expect(removed.assets).toEqual([]);
		expect(removed.libraryIds).toEqual([]);
		expect(removed.timelineCount).toBe(0);
		expect(removed.rawTracks).not.toEqual(before.rawTracks);
		await capture("native-media-history-removed.png");

		const undone = await shortcutUndo(removed);
		expect(undone.historyLength).toBe(before.historyLength);
		expect(undone.redoLength).toBe(1);
		expectRestored(before, undone);
		expectRuntimeMedia(undone.assets[0] as MediaAsset);

		const redone = await shortcutRedo(undone);
		expect(redone.historyLength).toBe(removed.historyLength);
		expect(redone.redoLength).toBe(0);
		expectRestored(removed, redone);
		await saveAndRefresh();
		const reopened = await state();
		expect(reopened.document.media).toEqual([]);
		expect(reopened.assets).toEqual([]);
		expect(reopened.libraryIds).toEqual([]);
		expect(reopened.timelineCount).toBe(0);
		expect(reopened.selected).toEqual([]);
		expect(reopened.historyLength).toBe(0);
		expect(reopened.redoLength).toBe(0);
		await capture("native-media-history-reopened.png");
	});

	it("imports a second real fixture through the file-input UI as one v2 history transaction and restores its exact source on undo and redo", async () => {
		await prepareWindowsProject();
		const before = await state();
		expect(before.assets).toHaveLength(1);
		expect(before.timelineCount).toBe(1);
		await observeWorkerEdits();
		const start = (await readWorkerEdits()).length;
		await importMedia("test-panoramic.mp4", true);
		await browser.waitUntil(
			async () => (await state()).libraryIds.length === 2,
			{
				timeout: 30_000,
				timeoutMsg: "second imported media item did not appear",
			},
		);
		await waitForMediaItem();
		const operation = await transactionSince(start, "media.import");
		const imported = await state();
		expect(imported.revision).toBe(before.revision + 1);
		expect(imported.historyLength).toBe(before.historyLength + 1);
		expect(imported.redoLength).toBe(0);
		expect(imported.timelineCount).toBe(before.timelineCount);
		const added = imported.assets.find(
			(asset) => !before.assets.some((known) => known.id === asset.id),
		);
		if (!added)
			throw new Error("second imported source missing from MediaManager");
		expect(added.name).toBe("test-panoramic.mp4");
		expectRuntimeMedia(added);
		if (
			!operation.media ||
			typeof operation.media !== "object" ||
			!("mediaId" in operation.media)
		)
			throw new Error("media.import descriptor missing mediaId");
		expect(operation.media.mediaId).toBe(added.id);
		await capture("native-media-history-imported.png");

		const undone = await shortcutUndo(imported);
		expect(undone.historyLength).toBe(before.historyLength);
		expect(undone.redoLength).toBe(1);
		expectRestored(before, undone);

		const redone = await shortcutRedo(undone);
		expect(redone.historyLength).toBe(imported.historyLength);
		expect(redone.redoLength).toBe(0);
		expectRestored(imported, redone);
		expectRuntimeMedia(
			redone.assets.find((asset) => asset.id === added.id) as MediaAsset,
		);
	});
});
