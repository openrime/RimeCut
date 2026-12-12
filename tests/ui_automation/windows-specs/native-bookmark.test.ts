import { join } from "node:path";
import type { EditorCore } from "../../../apps/web/src/core";
import type { MediaTime } from "../../../apps/web/src/lib/wasm";
import { prepareWindowsProject } from "../helpers/windows-history";
import {
	expectSettledWorkerEdit,
	observeWorkerEdits,
	readWorkerEdits,
} from "../helpers/worker-observer";

type EditorWindow = Window & { __rimecutEditor?: EditorCore };
type BookmarkState = {
	bookmarks: Array<{
		time: number;
		note?: string;
		color?: string;
		duration?: number;
	}>;
	revision: number;
	historyLength: number;
};

async function bookmarkState(): Promise<BookmarkState> {
	const result = await browser.executeAsync<
		(BookmarkState & { nativeBookmarks: unknown }) | { failure: string },
		[]
	>((done) => {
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
				!("bookmarks" in sessionScene) ||
				!Array.isArray(sessionScene.bookmarks)
			)
				throw new Error("Session bookmarks missing");
			done({
				bookmarks: scene.bookmarks,
				nativeBookmarks: sessionScene.bookmarks,
				revision: snapshot.revision.counter,
				historyLength: editor.command.getHistoryEntries().length,
			});
		})().catch((error) => done({ failure: String(error) }));
	});
	if ("failure" in result) throw new Error(result.failure);
	expect(result.nativeBookmarks).toEqual(result.bookmarks);
	const { nativeBookmarks: _nativeBookmarks, ...value } = result;
	return value;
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
			return entry.payload.command;
		});
}

function expectBookmarkCommand(
	command: unknown,
	action: "toggle" | "remove" | "update" | "move",
): asserts command is {
	kind: "timeline.edit-bookmark";
	payload: Record<string, unknown>;
} {
	if (!command || typeof command !== "object")
		throw new Error("Worker bookmark command missing");
	if (!("kind" in command) || command.kind !== "timeline.edit-bookmark")
		throw new Error("Worker did not receive timeline.edit-bookmark");
	if (
		!("payload" in command) ||
		!command.payload ||
		typeof command.payload !== "object"
	)
		throw new Error("Worker bookmark payload missing");
	if (!("action" in command.payload) || command.payload.action !== action)
		throw new Error(`expected bookmark ${action} action`);
}

describe("Native production bookmark lifecycle", () => {
	it("toggles an unaligned playhead through the actual toolbar button as one snapped Worker edit", async () => {
		await prepareWindowsProject();
		await observeWorkerEdits();
		const before = await bookmarkState();
		const start = (await readWorkerEdits()).length;
		const sought = await browser.execute((time) => {
			const editor = (window as EditorWindow).__rimecutEditor;
			if (!editor) throw new Error("production editor missing");
			editor.playback.seek({ time: time as MediaTime });
			return editor.playback.getCurrentTime();
		}, 61_234);
		expect(sought).toBe(61_234);
		const addBookmark = await $('button[aria-label="Add bookmark"]');
		await addBookmark.waitForDisplayed({ timeout: 30_000 });
		await addBookmark.click();
		await expectSettledWorkerEdit(start, "timeline.edit-bookmark");
		const [command] = await commandsSince(start);
		expectBookmarkCommand(command, "toggle");
		expect(command.payload).toMatchObject({
			payloadVersion: 1,
			time: 61_234,
			snapToFrame: true,
		});
		const after = await bookmarkState();
		expect(after.bookmarks).toEqual([{ time: 60_000 }]);
		expect(after.revision).toBe(before.revision + 1);
		expect(after.historyLength).toBe(before.historyLength + 1);
		await $('button[aria-label="Bookmark at 0.5s"]').waitForDisplayed({
			timeout: 30_000,
		});
		if (process.env.RIMECUT_E2E_RESULTS)
			await browser.saveScreenshot(
				join(process.env.RIMECUT_E2E_RESULTS, "native-bookmark-marker.png"),
			);
	});

	it("updates, clears, collides, removes, and history-restores native bookmarks", async () => {
		await prepareWindowsProject();
		await observeWorkerEdits();
		const initial = await browser.executeAsync<{ failure?: string }, []>(
			(done) => {
				void (async () => {
					const editor = (window as EditorWindow).__rimecutEditor;
					if (!editor) throw new Error("production editor missing");
					await editor.scenes.toggleBookmark({ time: 61_234 as MediaTime });
					done({});
				})().catch((error) => done({ failure: String(error) }));
			},
		);
		if (initial.failure) throw new Error(initial.failure);
		expect((await bookmarkState()).bookmarks).toEqual([{ time: 60_000 }]);

		const updateStart = (await readWorkerEdits()).length;
		const updated = await browser.executeAsync<{ failure?: string }, []>(
			(done) => {
				void (async () => {
					const editor = (window as EditorWindow).__rimecutEditor;
					if (!editor) throw new Error("production editor missing");
					await editor.scenes.updateBookmark({
						time: 60_000 as MediaTime,
						updates: {
							note: "Native bookmark",
							color: "#A1B2C3",
							duration: 24_000 as MediaTime,
						},
					});
					done({});
				})().catch((error) => done({ failure: String(error) }));
			},
		);
		if (updated.failure) throw new Error(updated.failure);
		await expectSettledWorkerEdit(updateStart, "timeline.edit-bookmark");
		const [updateCommand] = await commandsSince(updateStart);
		expectBookmarkCommand(updateCommand, "update");
		expect(updateCommand.payload).toMatchObject({
			payloadVersion: 1,
			time: 60_000,
			snapToFrame: true,
			updates: { note: "Native bookmark", color: "#A1B2C3", duration: 24_000 },
		});
		const afterUpdate = await bookmarkState();
		expect(afterUpdate.bookmarks).toEqual([
			{
				time: 60_000,
				note: "Native bookmark",
				color: "#A1B2C3",
				duration: 24_000,
			},
		]);
		await browser.refresh();
		await $('[data-testid="timeline-element"]').waitForDisplayed({
			timeout: 30_000,
		});
		expect((await bookmarkState()).bookmarks).toEqual(afterUpdate.bookmarks);
		await observeWorkerEdits();

		const clearStart = (await readWorkerEdits()).length;
		const cleared = await browser.executeAsync<{ failure?: string }, []>(
			(done) => {
				void (async () => {
					const editor = (window as EditorWindow).__rimecutEditor;
					if (!editor) throw new Error("production editor missing");
					await editor.scenes.updateBookmark({
						time: 60_000 as MediaTime,
						updates: { note: undefined },
					});
					done({});
				})().catch((error) => done({ failure: String(error) }));
			},
		);
		if (cleared.failure) throw new Error(cleared.failure);
		await expectSettledWorkerEdit(clearStart, "timeline.edit-bookmark");
		const [clearCommand] = await commandsSince(clearStart);
		expectBookmarkCommand(clearCommand, "update");
		expect(clearCommand.payload).toMatchObject({
			payloadVersion: 1,
			time: 60_000,
			snapToFrame: true,
			updates: { note: null },
		});
		const afterClear = await bookmarkState();
		expect(afterClear.bookmarks).toEqual([
			{ time: 60_000, color: "#A1B2C3", duration: 24_000 },
		]);

		await browser.keys(["Control", "z"]);
		await browser.waitUntil(
			async () => (await bookmarkState()).revision > afterClear.revision,
			{ timeout: 30_000 },
		);
		expect((await bookmarkState()).bookmarks).toEqual(afterUpdate.bookmarks);
		await browser.keys(["Control", "Shift", "z"]);
		await browser.waitUntil(
			async () => (await bookmarkState()).revision > afterClear.revision + 1,
			{ timeout: 30_000 },
		);
		expect((await bookmarkState()).bookmarks).toEqual(afterClear.bookmarks);
		const beforeCollision = await bookmarkState();
		const collisionStart = (await readWorkerEdits()).length;

		const collision = await browser.executeAsync<{ failure?: string }, []>(
			(done) => {
				void (async () => {
					const editor = (window as EditorWindow).__rimecutEditor;
					if (!editor) throw new Error("production editor missing");
					await editor.scenes.toggleBookmark({ time: 181_234 as MediaTime });
					await editor.scenes.moveBookmark({
						fromTime: 180_000 as MediaTime,
						toTime: 60_000 as MediaTime,
					});
					done({});
				})().catch((error) => done({ failure: String(error) }));
			},
		);
		if (collision.failure) throw new Error(collision.failure);
		const collided = await bookmarkState();
		expect(collided.bookmarks).toEqual([
			{ time: 60_000, color: "#A1B2C3", duration: 24_000 },
			{ time: 60_000 },
		]);
		expect(collided.revision).toBe(beforeCollision.revision + 2);
		expect(collided.historyLength).toBe(beforeCollision.historyLength + 2);
		const collisionCommands = await commandsSince(collisionStart);
		expect(collisionCommands).toHaveLength(2);
		expectBookmarkCommand(collisionCommands[0], "toggle");
		expectBookmarkCommand(collisionCommands[1], "move");
		expect(collisionCommands[1].payload).toMatchObject({
			payloadVersion: 1,
			time: 180_000,
			toTime: 60_000,
			snapToFrame: true,
		});
		const removeStart = (await readWorkerEdits()).length;
		const removed = await browser.executeAsync<{ failure?: string }, []>(
			(done) => {
				void (async () => {
					const editor = (window as EditorWindow).__rimecutEditor;
					if (!editor) throw new Error("production editor missing");
					await editor.scenes.removeBookmark({ time: 60_000 as MediaTime });
					done({});
				})().catch((error) => done({ failure: String(error) }));
			},
		);
		if (removed.failure) throw new Error(removed.failure);
		await expectSettledWorkerEdit(removeStart, "timeline.edit-bookmark");
		const [removeCommand] = await commandsSince(removeStart);
		expectBookmarkCommand(removeCommand, "remove");
		expect(removeCommand.payload).toMatchObject({
			payloadVersion: 1,
			time: 60_000,
			snapToFrame: true,
		});
		const afterRemove = await bookmarkState();
		expect(afterRemove.bookmarks).toEqual([]);
		expect(afterRemove.revision).toBe(collided.revision + 1);
		expect(afterRemove.historyLength).toBe(collided.historyLength + 1);
		await browser.refresh();
		await $('[data-testid="timeline-element"]').waitForDisplayed({
			timeout: 30_000,
		});
		expect((await bookmarkState()).bookmarks).toEqual(afterRemove.bookmarks);
	});

	it("rejects missing direct targets without mutation and serializes two rapid toolbar toggles", async () => {
		await prepareWindowsProject();
		await observeWorkerEdits();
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
				const outcome = await session.executeEdit({
					kind: "timeline.edit-bookmark",
					commandId: `native-invalid-bookmark-${before.revision.counter}`,
					expectedRevision: before.revision.counter,
					sceneId: editor.scenes.getActiveScene().id,
					payload: {
						payloadVersion: 1,
						action: "update",
						time: 60_000,
						updates: { note: "missing" },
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

		const start = (await readWorkerEdits()).length;
		const rapid = await browser.execute((time) => {
			const editor = (window as EditorWindow).__rimecutEditor;
			if (!editor) throw new Error("production editor missing");
			editor.playback.seek({ time: time as MediaTime });
			const button = document.querySelector<HTMLButtonElement>(
				'button[aria-label="Add bookmark"]',
			);
			if (!button) throw new Error("native add bookmark button unavailable");
			button.click();
			button.click();
			return true;
		}, 61_234);
		expect(rapid).toBe(true);
		await browser.waitUntil(
			async () => (await commandsSince(start)).length === 2,
			{
				timeout: 30_000,
			},
		);
		for (const command of await commandsSince(start)) {
			expectBookmarkCommand(command, "toggle");
			expect(command.payload).toMatchObject({
				payloadVersion: 1,
				time: 61_234,
				snapToFrame: true,
			});
		}
		expect((await bookmarkState()).bookmarks).toEqual([]);
	});
});
