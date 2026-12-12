import { expect } from "@wdio/globals";
import type { EditorCore } from "../../../apps/web/src/core";
import type { ProjectDocument } from "@rimecut/api/headless";
import { prepareWindowsProject } from "../helpers/windows-history";
import {
	commitNativeInput,
	setNativeInputDraft,
} from "../helpers/native-input";
import {
	observeWorkerEdits,
	readWorkerEdits,
} from "../helpers/worker-observer";

type EditorWindow = Window & { __rimecutEditor?: EditorCore };
type State = {
	document: ProjectDocument;
	projectId: string;
	projectTitle: string;
	sceneIds: string[];
	activeSceneId: string;
	historyLength: number;
	redoLength: number;
};

async function state(): Promise<State> {
	const value = await browser.executeAsync<State | { failure: string }, []>(
		(done) => {
			void (async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				const session = editor?.getHeadlessSession();
				if (!editor || !session)
					throw new Error("actual editor Session unavailable");
				done({
					document: await session.snapshot(),
					projectId: editor.project.getActive().metadata.id,
					projectTitle: editor.project.getActive().metadata.name,
					sceneIds: editor.scenes.getScenes().map((entry) => entry.id),
					activeSceneId: editor.scenes.getActiveScene().id,
					historyLength: editor.command.getHistoryEntries().length,
					redoLength: editor.command.getRedoEntries().length,
				});
			})().catch((error) => done({ failure: String(error) }));
		},
	);
	if ("failure" in value) throw new Error(value.failure);
	expect(value.document.projectId).toBe(value.projectId);
	expect(value.sceneIds).toEqual(
		value.document.scenes.map((entry) => entry.sceneId),
	);
	expect(value.activeSceneId).toBe(value.document.currentSceneId);
	expect(value.projectTitle).toBe(value.document.metadata.title);
	return value;
}

async function transactionSince(start: number, ops: string[]) {
	await browser.waitUntil(
		async () =>
			(await readWorkerEdits())
				.slice(start)
				.some(
					(entry) => entry.direction === "response" && entry.method === "apply",
				),
		{ timeout: 30_000 },
	);
	const requests = (await readWorkerEdits())
		.slice(start)
		.filter(
			(entry) => entry.direction === "request" && entry.method === "apply",
		);
	expect(requests).toHaveLength(1);
	const payload = requests[0]?.payload;
	if (!payload || typeof payload !== "object" || !("command" in payload))
		throw new Error("transaction envelope missing");
	const command = payload.command;
	if (
		!command ||
		typeof command !== "object" ||
		!("kind" in command) ||
		!("payload" in command)
	)
		throw new Error("transaction command missing");
	expect(command.kind).toBe("project.transaction");
	const body = command.payload;
	if (
		!body ||
		typeof body !== "object" ||
		!("operations" in body) ||
		!Array.isArray(body.operations)
	)
		throw new Error("typed operations missing");
	expect(body.operations.map((entry) => entry.op)).toEqual(ops);
}

async function undoRedo(before: State, after: State) {
	await browser.keys("Escape");
	await browser.execute(() =>
		(document.activeElement as HTMLElement | null)?.blur(),
	);
	await browser.keys(["Control", "z"]);
	await browser.waitUntil(
		async () =>
			(await state()).document.revision.counter >
			after.document.revision.counter,
		{ timeout: 30_000 },
	);
	const undone = await state();
	expect(undone.document.scenes).toEqual(before.document.scenes);
	expect(undone.document.timeline).toEqual(before.document.timeline);
	expect(undone.document.renderSettings).toEqual(
		before.document.renderSettings,
	);
	expect(undone.document.metadata.title).toBe(before.document.metadata.title);
	expect(undone.historyLength).toBe(before.historyLength);
	await browser.keys(["Control", "Shift", "z"]);
	await browser.waitUntil(
		async () =>
			(await state()).document.revision.counter >
			undone.document.revision.counter,
		{ timeout: 30_000 },
	);
	const redone = await state();
	expect(redone.document.scenes).toEqual(after.document.scenes);
	expect(redone.document.timeline).toEqual(after.document.timeline);
	expect(redone.document.renderSettings).toEqual(after.document.renderSettings);
	expect(redone.document.metadata.title).toBe(after.document.metadata.title);
	expect(redone.historyLength).toBe(after.historyLength);
}

async function reopen(expected: State) {
	const flushed = await browser.executeAsync<{ failure?: string }, []>(
		(done) => {
			void (async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				if (!editor) throw new Error("editor missing");
				await editor.save.flush();
				done({});
			})().catch((error) => done({ failure: String(error) }));
		},
	);
	if (flushed.failure) throw new Error(flushed.failure);
	await browser.refresh();
	await $('[data-testid="scenes-view-trigger"]').waitForDisplayed({
		timeout: 30_000,
	});
	await browser.waitUntil(
		async () => {
			try {
				expect((await state()).document.scenes).toEqual(
					expected.document.scenes,
				);
				return true;
			} catch {
				return false;
			}
		},
		{ timeout: 30_000 },
	);
	const actual = await state();
	expect(actual.document.renderSettings).toEqual(
		expected.document.renderSettings,
	);
	expect(actual.document.timeline).toEqual(expected.document.timeline);
	expect(actual.document.metadata.title).toBe(expected.document.metadata.title);
	expect(actual.document.revision.counter).toBeGreaterThanOrEqual(
		expected.document.revision.counter,
	);
	expect(actual.historyLength).toBe(0);
	expect(actual.redoLength).toBe(0);
}

async function exitToProjects() {
	await browser.keys("Escape");
	const trigger = await $('[data-testid="project-menu-trigger"]');
	// Radix opens on pointerdown; this driver click omits that event.
	await browser.execute(
		(element) =>
			element.dispatchEvent(
				new PointerEvent("pointerdown", {
					bubbles: true,
					cancelable: true,
					button: 0,
					buttons: 1,
					ctrlKey: false,
					pointerId: 1,
					pointerType: "mouse",
					isPrimary: true,
				}),
			),
		trigger,
	);
	const exit = await $('[data-testid="exit-project-menu-item"]');
	await exit.waitForDisplayed({ timeout: 10_000 });
	await exit.click();
	await $('[data-testid="new-project-button"]').waitForDisplayed({
		timeout: 30_000,
	});
	expect(new URL(await browser.getUrl()).pathname).toBe("/projects");
}

async function projectCardAction(
	projectId: string,
	action: "Rename" | "Duplicate",
) {
	const link = await $(`a[href="/editor/${projectId}"]`);
	await link.waitForDisplayed({ timeout: 30_000 });
	await link.moveTo();
	const trigger = await link.$("..").$('button[aria-label="Project menu"]');
	await browser.execute(
		(element) =>
			element.dispatchEvent(
				new PointerEvent("pointerdown", {
					bubbles: true,
					cancelable: true,
					button: 0,
					buttons: 1,
					ctrlKey: false,
					pointerId: 1,
					pointerType: "mouse",
					isPrimary: true,
				}),
			),
		trigger,
	);
	const item = await $(
		`//*[@role="menuitem" and normalize-space()="${action}"]`,
	);
	await item.waitForDisplayed({ timeout: 10_000 });
	await item.click();
}

async function openProjectCard(projectId: string) {
	await $(`a[href="/editor/${projectId}"]`).click();
	await $('[data-testid="scenes-view-trigger"]').waitForDisplayed({
		timeout: 30_000,
	});
	const opened = await state();
	expect(opened.projectId).toBe(projectId);
	expect(decodeURIComponent(new URL(await browser.getUrl()).pathname)).toBe(
		`/editor/${projectId}`,
	);
	return opened;
}

describe("Native atomic project transactions", () => {
	it("opens a Projects-created legacy project across the native scene Date boundary", async () => {
		// This fixture clicks New project on /projects before importing real media;
		// creation must adapt the legacy scene's Date values into a native Session.
		await prepareWindowsProject();
		const opened = await state();
		expect(opened.sceneIds).toHaveLength(1);
		expect(Number.isFinite(opened.document.metadata.createdAtMs)).toBe(true);
		const validDates = await browser.execute(() => {
			const editor = (window as EditorWindow).__rimecutEditor;
			if (!editor) throw new Error("editor missing");
			const project = editor.project.getActive();
			const dates = [
				project.metadata.createdAt,
				project.metadata.updatedAt,
				...editor.scenes
					.getScenes()
					.flatMap((scene) => [scene.createdAt, scene.updatedAt]),
			];
			return dates.every(
				(value) => value instanceof Date && Number.isFinite(value.getTime()),
			);
		});
		expect(validDates).toBe(true);
		await $('[data-testid="timeline-element"]').waitForDisplayed({
			timeout: 15_000,
		});
	});

	it("renames and duplicates a saved canonical project through Projects UI without losing identity, scenes, settings, or the active rename undo baseline", async () => {
		await prepareWindowsProject();
		const suffix = Date.now();
		const titleA = `Canonical project A ${suffix}`;
		const titleB = `Canonical project B ${suffix}`;
		const titleC = `Canonical project C ${suffix}`;
		const initial = await state();
		const title = await $(`input[title="${initial.projectTitle}"]`);
		await setNativeInputDraft(title, titleA);
		await commitNativeInput(title);
		await browser.waitUntil(
			async () => (await state()).projectTitle === titleA,
			{
				timeout: 30_000,
			},
		);
		await $('[data-testid="assets-tab-settings"]').click();
		await $('//button[@role="combobox" and contains(., "30")]').click();
		await $('//*[@role="option" and normalize-space()="24 fps"]').click();
		await browser.waitUntil(
			async () => (await state()).document.timeline.frameRateNumerator === 24,
			{ timeout: 30_000 },
		);
		await $('[data-testid="scenes-view-trigger"]').click();
		await $('[data-testid="new-scene-button"]').click();
		await setNativeInputDraft(
			await $('[data-testid="new-scene-name-input"]'),
			"Retained canonical scene",
		);
		await $('[data-testid="create-scene-button"]').click();
		await browser.waitUntil(async () => (await state()).sceneIds.length === 2, {
			timeout: 30_000,
		});
		const savedA = await state();
		expect(savedA.document.renderSettings).toBeDefined();
		const flushed = await browser.executeAsync<{ failure?: string }, []>(
			(done) => {
				void (async () => {
					const editor = (window as EditorWindow).__rimecutEditor;
					if (!editor) throw new Error("editor missing");
					await editor.save.flush();
					done({});
				})().catch((error) => done({ failure: String(error) }));
			},
		);
		if (flushed.failure) throw new Error(flushed.failure);
		await exitToProjects();
		await projectCardAction(savedA.projectId, "Rename");
		const renameInput = await $(
			'[role="dialog"] input[placeholder="Enter a new name"]',
		);
		await renameInput.waitForDisplayed({ timeout: 10_000 });
		await setNativeInputDraft(renameInput, titleB);
		await $('//*[@role="dialog"]//button[normalize-space()="Rename"]').click();
		await renameInput.waitForDisplayed({ reverse: true, timeout: 30_000 });
		const sourceLink = await $(`a[href="/editor/${savedA.projectId}"]`);
		await browser.waitUntil(
			async () => (await sourceLink.$("h3").getText()) === titleB,
			{
				timeout: 30_000,
			},
		);
		await projectCardAction(savedA.projectId, "Duplicate");
		const duplicateLink = await $(
			`//a[starts-with(@href, "/editor/")][.//h3[normalize-space()="(1) ${titleB}"]]`,
		);
		await duplicateLink.waitForDisplayed({ timeout: 30_000 });
		const duplicateHref = await duplicateLink.getAttribute("href");
		const duplicateId = decodeURIComponent(
			new URL(duplicateHref, await browser.getUrl()).pathname
				.split("/")
				.pop() ?? "",
		);
		expect(duplicateId).not.toBe(savedA.projectId);
		const duplicate = await openProjectCard(duplicateId);
		expect(duplicate.projectTitle).toBe(`(1) ${titleB}`);
		expect(duplicate.document.scenes).toEqual(savedA.document.scenes);
		expect(duplicate.activeSceneId).toBe(savedA.activeSceneId);
		expect(duplicate.document.timeline).toEqual(savedA.document.timeline);
		expect(duplicate.document.renderSettings).toEqual(
			savedA.document.renderSettings,
		);
		expect(duplicate.historyLength).toBe(0);
		expect(duplicate.redoLength).toBe(0);
		if (process.env.RIMECUT_E2E_RESULTS)
			await browser.saveScreenshot(
				`${process.env.RIMECUT_E2E_RESULTS}/canonical-project-duplicate.png`,
			);
		await exitToProjects();
		const savedB = await openProjectCard(savedA.projectId);
		expect(savedB.projectTitle).toBe(titleB);
		expect(savedB.document.scenes).toEqual(savedA.document.scenes);
		expect(savedB.document.timeline).toEqual(savedA.document.timeline);
		expect(savedB.document.renderSettings).toEqual(
			savedA.document.renderSettings,
		);
		const activeTitle = await $(`input[title="${titleB}"]`);
		await setNativeInputDraft(activeTitle, titleC);
		await commitNativeInput(activeTitle);
		await browser.waitUntil(
			async () => (await state()).projectTitle === titleC,
			{
				timeout: 30_000,
			},
		);
		// The native undo snapshot must start at the saved Projects-page rename B,
		// not the older title A embedded in the original canonical checkpoint.
		await undoRedo(savedB, await state());
	});

	it("keeps a committed project title read-only focus cycle out of native history", async () => {
		await prepareWindowsProject();
		const before = await state();
		const title = await $(`input[title="${before.projectTitle}"]`);
		const name = `Native single rename ${Date.now()}`;
		await setNativeInputDraft(title, name);
		await commitNativeInput(title);
		await browser.waitUntil(
			async () => {
				const current = await state();
				return (
					current.projectTitle === name &&
					current.historyLength === before.historyLength + 1
				);
			},
			{ timeout: 30_000 },
		);
		const renamed = await state();
		expect(await title.getProperty("readOnly")).toBe(true);
		await browser.executeAsync(
			(element: HTMLInputElement, done: () => void) => {
				element.focus();
				element.blur();
				requestAnimationFrame(() => requestAnimationFrame(done));
			},
			title,
		);
		expect(await state()).toEqual(renamed);
		await undoRedo(before, renamed);
	});

	it("creates and activates a scene through its real dialog with one native history and durable canonical reopen", async () => {
		await prepareWindowsProject();
		await observeWorkerEdits();
		const before = await state();
		await $('[data-testid="scenes-view-trigger"]').click();
		await $('[data-testid="new-scene-button"]').click();
		const name = await $('[data-testid="new-scene-name-input"]');
		await setNativeInputDraft(name, "Native atomic scene");
		const start = (await readWorkerEdits()).length;
		await $('[data-testid="create-scene-button"]').click();
		await transactionSince(start, [
			"scene.create",
			"scene.set-current",
			"project.update-metadata",
		]);
		const after = await state();
		expect(after.document.revision.counter).toBe(
			before.document.revision.counter + 1,
		);
		expect(after.historyLength).toBe(before.historyLength + 1);
		expect(after.sceneIds).toHaveLength(before.sceneIds.length + 1);
		expect(after.activeSceneId).not.toBe(before.activeSceneId);
		await undoRedo(before, after);
		await reopen(await state());
	});

	it("commits actual FPS and title controls as native transactions and restores mixed history with canonical persistence", async () => {
		await prepareWindowsProject();
		await observeWorkerEdits();
		await $('[data-testid="assets-tab-settings"]').click();
		const before = await state();
		let start = (await readWorkerEdits()).length;
		await $('//button[@role="combobox" and contains(., "30")]').click();
		await $('//*[@role="option" and normalize-space()="24 fps"]').click();
		await transactionSince(start, [
			"project.update-settings",
			"project.update-metadata",
		]);
		const fps = await state();
		expect(fps.document.timeline.frameRateNumerator).toBe(24);
		expect(fps.historyLength).toBe(before.historyLength + 1);
		await undoRedo(before, fps);
		const beforeTitle = await state();
		const title = await $(`input[title="${beforeTitle.projectTitle}"]`);
		await setNativeInputDraft(title, "Native canonical title");
		start = (await readWorkerEdits()).length;
		await commitNativeInput(title);
		await transactionSince(start, [
			"project.update-metadata",
			"project.update-metadata",
		]);
		const afterTitle = await state();
		expect(afterTitle.projectTitle).toBe("Native canonical title");
		expect(afterTitle.historyLength).toBe(beforeTitle.historyLength + 1);
		await undoRedo(beforeTitle, afterTitle);
		await reopen(await state());
	});

	it("rejects a late scene deletion in a compound manager transaction without publishing partial scenes or history", async () => {
		await prepareWindowsProject();
		const repaired = await browser.executeAsync<{ failure?: string }, []>(
			(done) => {
				void (async () => {
					const editor = (window as EditorWindow).__rimecutEditor;
					if (!editor) throw new Error("editor missing");
					await editor.scenes.repairScenes();
					done({});
				})().catch((error) => done({ failure: String(error) }));
			},
		);
		if (repaired.failure) throw new Error(repaired.failure);
		await observeWorkerEdits();
		const before = await state();
		const result = await browser.executeAsync<{ rejection?: string }, [string]>(
			(mainId, done) => {
				void (async () => {
					const editor = (window as EditorWindow).__rimecutEditor;
					if (!editor) throw new Error("editor missing");
					const source = editor.scenes.getActiveScene();
					await editor.scenes.replaceScene({
						scene: {
							...source,
							id: "native-rejected-replacement",
							isMain: false,
						},
						replacedSceneId: mainId,
					});
					done({});
				})().catch((error) => done({ rejection: String(error) }));
			},
			before.activeSceneId,
		);
		expect(result.rejection).toMatch(/main scene/i);
		expect(await state()).toEqual(before);
		await reopen(before);
	});
	it("reorders scenes with the keyboard grip and bulk-deletes selected rows as single native transactions with complete undo/redo and durable fallback", async () => {
		await prepareWindowsProject();
		await observeWorkerEdits();
		const initial = await state();
		expect(initial.sceneIds).toHaveLength(1);
		const mainId = initial.activeSceneId;
		const sheet = '[role="dialog"]:has([data-testid="new-scene-button"])';
		const row = (sceneId: string) =>
			$(`${sheet} [data-rfd-draggable-id="${sceneId}"]`);
		const sceneButton = (sceneId: string) =>
			row(sceneId).$('[data-testid^="scene-item-"]');
		const orderedIds = (current: State) =>
			[...current.document.scenes]
				.sort(
					(a, b) => Number(a.payload.order ?? 0) - Number(b.payload.order ?? 0),
				)
				.map((scene) => scene.sceneId);
		const withoutRevision = ({
			revision: _revision,
			...document
		}: ProjectDocument) => document;
		const reopenContent = (document: ProjectDocument) => {
			const { metadata, ...content } = withoutRevision(document);
			// EditorProvider's history:none repair refreshes this annotation on reopen.
			const { updatedAtMs: _updatedAtMs, ...businessMetadata } = metadata;
			return { ...content, metadata: businessMetadata };
		};
		const settled = async (matches: (current: State) => boolean) => {
			await browser.waitUntil(
				async () => {
					try {
						return matches(await state());
					} catch {
						// The Worker response can precede manager/history publication.
						return false;
					}
				},
				{ timeout: 30_000 },
			);
			return state();
		};
		const fullUndoRedo = async (before: State, after: State) => {
			await browser.keys("Escape");
			await $(sheet).waitForDisplayed({ reverse: true, timeout: 10_000 });
			await browser.execute(() =>
				(document.activeElement as HTMLElement | null)?.blur(),
			);
			await browser.keys(["Control", "z"]);
			const undone = await settled(
				(current) =>
					current.document.revision.counter > after.document.revision.counter &&
					current.historyLength === before.historyLength &&
					current.redoLength === 1,
			);
			expect(withoutRevision(undone.document)).toEqual(
				withoutRevision(before.document),
			);
			expect(undone.activeSceneId).toBe(before.activeSceneId);
			await browser.keys(["Control", "Shift", "z"]);
			const redone = await settled(
				(current) =>
					current.document.revision.counter >
						undone.document.revision.counter &&
					current.historyLength === after.historyLength &&
					current.redoLength === 0,
			);
			expect(withoutRevision(redone.document)).toEqual(
				withoutRevision(after.document),
			);
			expect(redone.activeSceneId).toBe(after.activeSceneId);
		};

		await $('[data-testid="scenes-view-trigger"]').click();
		await $(sheet).waitForDisplayed({ timeout: 10_000 });
		const auxiliaryIds: string[] = [];
		for (const name of ["Native scene reorder A", "Native scene reorder B"]) {
			const beforeCreate = await state();
			await $(`${sheet} [data-testid="new-scene-button"]`).click();
			const input = await $('[data-testid="new-scene-name-input"]');
			await input.waitForDisplayed({ timeout: 10_000 });
			await setNativeInputDraft(input, name);
			await $('[data-testid="create-scene-button"]').click();
			await input.waitForDisplayed({ reverse: true, timeout: 30_000 });
			const created = await settled(
				(current) =>
					current.sceneIds.length === beforeCreate.sceneIds.length + 1 &&
					current.historyLength === beforeCreate.historyLength + 1 &&
					!beforeCreate.sceneIds.includes(current.activeSceneId),
			);
			auxiliaryIds.push(created.activeSceneId);
			expect(await sceneButton(created.activeSceneId).getText()).toBe(name);
		}
		const [firstId, secondId] = auxiliaryIds;
		if (!firstId || !secondId) throw new Error("two auxiliary scenes required");
		const beforeReorder = await state();
		expect(orderedIds(beforeReorder)).toEqual([mainId, firstId, secondId]);
		expect(beforeReorder.activeSceneId).toBe(secondId);

		const grip = await row(secondId).$(
			`[data-rfd-drag-handle-draggable-id="${secondId}"]`,
		);
		const contextId = await grip.getAttribute(
			"data-rfd-drag-handle-context-id",
		);
		if (!contextId) throw new Error("scene keyboard drag context missing");
		const announcement = await $(`[id="rfd-announcement-${contextId}"]`);
		await grip.click();
		await browser.waitUntil(() => grip.isFocused(), { timeout: 10_000 });
		const reorderStart = (await readWorkerEdits()).length;
		await browser.keys(" ");
		await browser.waitUntil(
			async () =>
				/lifted an item in position 3/.test(
					String(await announcement.getProperty("textContent")),
				),
			{ timeout: 10_000 },
		);
		await browser.keys("ArrowUp");
		await browser.waitUntil(
			async () =>
				/moved the item from position 3\s+to position 2/.test(
					String(await announcement.getProperty("textContent")),
				),
			{ timeout: 10_000 },
		);
		await browser.keys(" ");
		await transactionSince(reorderStart, [
			"scene.reorder",
			"project.update-metadata",
		]);
		const reordered = await settled(
			(current) =>
				current.historyLength === beforeReorder.historyLength + 1 &&
				orderedIds(current).join(",") === [mainId, secondId, firstId].join(","),
		);
		expect(reordered.document.revision.counter).toBe(
			beforeReorder.document.revision.counter + 1,
		);
		expect(reordered.activeSceneId).toBe(secondId);
		const reorderRequest = (await readWorkerEdits())
			.slice(reorderStart)
			.find(
				(entry) => entry.direction === "request" && entry.method === "apply",
			);
		expect(reorderRequest?.payload).toMatchObject({
			command: {
				kind: "project.transaction",
				payload: {
					operations: [
						{ op: "scene.reorder", fromIndex: 2, toIndex: 1 },
						{ op: "project.update-metadata" },
					],
				},
			},
		});
		expect(
			await browser.execute(
				(selector) =>
					Array.from(
						document.querySelectorAll(`${selector} [data-rfd-draggable-id]`),
						(element) => element.getAttribute("data-rfd-draggable-id"),
					),
				sheet,
			),
		).toEqual([mainId, secondId, firstId]);
		await fullUndoRedo(beforeReorder, reordered);

		// fullUndoRedo closes the sheet before using the real editor shortcuts.
		await $(sheet).waitForDisplayed({ reverse: true, timeout: 10_000 });
		await $('[data-testid="scenes-view-trigger"]').click();
		await $(sheet).waitForDisplayed({ timeout: 10_000 });
		await $(sheet).$("button=Select").click();
		await sceneButton(mainId).click();
		const deleteOne = await $(sheet).$("button=Delete (1)");
		await deleteOne.waitForDisplayed({ timeout: 10_000 });
		expect(await deleteOne.isEnabled()).toBe(false);
		await sceneButton(mainId).click();
		// Selection order deliberately differs from the reordered row order.
		await sceneButton(firstId).click();
		await sceneButton(secondId).click();
		const deleteTwo = await $(sheet).$("button=Delete (2)");
		await deleteTwo.waitForEnabled({ timeout: 10_000 });
		const beforeDelete = await state();
		expect(beforeDelete.activeSceneId).toBe(secondId);
		expect(withoutRevision(beforeDelete.document)).toEqual(
			withoutRevision(reordered.document),
		);
		await deleteTwo.click();
		const confirmation = await $(
			'//div[@role="dialog"][.//h2[normalize-space()="Delete scenes"]]',
		);
		await confirmation.waitForDisplayed({ timeout: 10_000 });
		const deleteStart = (await readWorkerEdits()).length;
		await confirmation.$("button=Delete").click();
		await confirmation.waitForDisplayed({ reverse: true, timeout: 10_000 });
		await transactionSince(deleteStart, [
			"scene.remove",
			"project.update-metadata",
		]);
		const deleted = await settled(
			(current) =>
				current.sceneIds.length === 1 &&
				current.activeSceneId === mainId &&
				current.historyLength === beforeDelete.historyLength + 1,
		);
		expect(deleted.sceneIds).toEqual([mainId]);
		expect(deleted.document.currentSceneId).toBe(mainId);
		expect(deleted.document.scenes).toEqual([
			beforeDelete.document.scenes.find((scene) => scene.sceneId === mainId),
		]);
		expect(deleted.document.revision.counter).toBe(
			beforeDelete.document.revision.counter + 1,
		);
		const deleteRequest = (await readWorkerEdits())
			.slice(deleteStart)
			.find(
				(entry) => entry.direction === "request" && entry.method === "apply",
			);
		expect(deleteRequest?.payload).toMatchObject({
			command: {
				kind: "project.transaction",
				payload: {
					operations: [
						{ op: "scene.remove", sceneIds: [firstId, secondId] },
						{ op: "project.update-metadata" },
					],
				},
			},
		});
		await $(sheet).$("button=Select").waitForDisplayed({ timeout: 10_000 });
		expect(
			await $(`${sheet} [data-testid="scene-item-aux"]`).isExisting(),
		).toBe(false);
		await fullUndoRedo(beforeDelete, deleted);
		const saved = await state();
		await reopen(saved); // Flushes save, refreshes the native editor, and asserts empty history.
		const reopened = await state();
		expect(reopenContent(reopened.document)).toEqual(
			reopenContent(saved.document),
		);
		expect(reopened.activeSceneId).toBe(mainId);
		await $('[data-testid="scenes-view-trigger"]').click();
		await $(sheet).waitForDisplayed({ timeout: 10_000 });
		await sceneButton(mainId).waitForDisplayed({ timeout: 10_000 });
		expect(
			await $(`${sheet} [data-testid="scene-item-aux"]`).isExisting(),
		).toBe(false);
		if (process.env.RIMECUT_E2E_RESULTS)
			await browser.saveScreenshot(
				`${process.env.RIMECUT_E2E_RESULTS}/scene-main-fallback.png`,
			);
	});
});
