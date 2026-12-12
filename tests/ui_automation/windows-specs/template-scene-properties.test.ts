import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { EditorCore } from "../../../apps/web/src/core";
import {
	addClipToTimeline,
	clearAppState,
	clickTestId,
	ensureAssetsSheet,
	ensurePropertiesSheet,
	importMedia,
	openNewProject,
	waitForMediaItem,
} from "../helpers/editor";

interface EditorWindow extends Window {
	__rimecutEditor?: EditorCore;
}

const resultsDirectory = resolve(
	process.env.RIMECUT_E2E_RESULTS || "./e2e-results",
);
const templateDescription = "Customize template parameters and media";

async function closeSheets() {
	await browser.execute(() => {
		for (const button of document.querySelectorAll<HTMLButtonElement>(
			'[role="dialog"] button',
		)) {
			if (button.textContent?.trim() === "Close") button.click();
		}
	});
	await browser.waitUntil(
		() =>
			browser.execute(() => document.querySelector('[role="dialog"]') === null),
		{ timeout: 10000, timeoutMsg: "Sheet did not close" },
	);
}

async function clearSelection() {
	await browser.execute(() => {
		const editor = (window as EditorWindow).__rimecutEditor;
		if (!editor) throw new Error("Editor unavailable");
		editor.selection.clearSelection();
	});
	await closeSheets();
	await ensurePropertiesSheet();
}

async function state() {
	return browser.execute(() => {
		const editor = (window as EditorWindow).__rimecutEditor;
		if (!editor) throw new Error("Editor unavailable");
		const scene = editor.scenes.getActiveScene();
		return {
			id: scene.id,
			isMain: scene.isMain,
			templateId: scene.templateMeta?.templateId ?? null,
			selected: editor.selection.getSelectedElements().length,
			videos: scene.tracks.main.elements.filter(
				(element) => element.type === "video",
			).length,
			templateClips: scene.tracks.main.elements.filter(
				(element) => element.type === "template-clip",
			).length,
			text: document.body.innerText,
		};
	});
}

async function expectOrdinaryScene(isMain: boolean) {
	await browser.waitUntil(
		async () => {
			const current = await state();
			return (
				current.isMain === isMain &&
				current.selected === 0 &&
				current.text.includes(
					"Click an element on the timeline to edit its properties",
				)
			);
		},
		{ timeout: 30000, timeoutMsg: "Ordinary scene empty state did not render" },
	);
	const current = await state();
	expect(current.templateId).toBeNull();
	expect(current.videos).toBeGreaterThan(0);
	expect(current.templateClips).toBe(0);
	expect(current.text).not.toContain(templateDescription);
	expect(current.text).not.toContain("Template Scene");
	return current;
}

describe("Template scene identity regression", () => {
	before(async () => {
		await clearAppState();
		await openNewProject();
		await importMedia("test-panoramic.mp4");
		await waitForMediaItem();
		await addClipToTimeline();
	});

	it("keeps panorama properties and ordinary main scene empty state", async () => {
		await closeSheets();
		await clickTestId("timeline-element");
		await ensurePropertiesSheet();
		await $('[data-testid="properties-tab-media"]').waitForExist({
			timeout: 15000,
		});
		await clearSelection();
		await expectOrdinaryScene(true);
	});

	it("keeps a normal secondary scene ordinary after adding panorama media", async () => {
		await closeSheets();
		await clickTestId("scenes-view-trigger");
		await clickTestId("new-scene-button");
		await $('[data-testid="new-scene-name-input"]').setValue(
			"Ordinary panorama scene",
		);
		await clickTestId("create-scene-button");
		await closeSheets();
		await ensureAssetsSheet();
		await addClipToTimeline();
		await clearSelection();
		await expectOrdinaryScene(false);
	});

	it("preserves ordinary secondary scene identity after save and reload", async () => {
		const before = await expectOrdinaryScene(false);
		const saved = await browser.executeAsync(
			(done: (result: string) => void) => {
				const editor = (window as EditorWindow).__rimecutEditor;
				if (!editor) return done("Editor unavailable");
				void editor.save.flush().then(
					() => done("ok"),
					(error) => done(String(error)),
				);
			},
		);
		expect(saved).toBe("ok");
		await browser.refresh();
		await browser.waitUntil(
			() =>
				browser.execute(
					() =>
						Boolean(
							(window as EditorWindow).__rimecutEditor?.getHeadlessSession(),
						) &&
						document.querySelector('[data-testid="scenes-view-trigger"]') !==
							null,
				),
			{ timeout: 60000, timeoutMsg: "Editor did not recover after reload" },
		);
		await clearSelection();
		const after = await expectOrdinaryScene(false);
		expect(after.id).toBe(before.id);
		mkdirSync(resultsDirectory, { recursive: true });
		await browser.saveScreenshot(
			join(resultsDirectory, "ordinary-panorama-secondary-reloaded.png"),
		);
		writeFileSync(
			join(resultsDirectory, "ordinary-panorama-scene-state.json"),
			JSON.stringify(after, null, 2),
		);
	});

	it("keeps genuine template controls and their missing-definition fallback", async () => {
		const inserted = await browser.executeAsync(
			(done: (result: string) => void) => {
				void (async () => {
					const editor = (window as EditorWindow).__rimecutEditor;
					if (!editor) throw new Error("Editor unavailable");
					const definition = editor.templates
						.listTemplates()
						.find((item) => item.params.length > 0);
					if (!definition)
						throw new Error("Built-in template with parameters unavailable");
					const scene = editor.templates.insertTemplateScene(definition.id);
					if (!scene) throw new Error("Template instantiation failed");
					await editor.scenes.insertScene({ scene });
					editor.selection.clearSelection();
					done(definition.name);
				})().catch((error) => done(`error: ${String(error)}`));
			},
		);
		expect(inserted.startsWith("error:")).toBe(false);
		await clearSelection();
		await browser.waitUntil(
			async () => (await state()).text.includes(templateDescription),
			{ timeout: 30000 },
		);
		expect((await state()).text).toContain(inserted);
		expect((await state()).text).toContain("Template Parameters");
		const fallback = await browser.executeAsync(
			(done: (result: string) => void) => {
				void (async () => {
					const editor = (window as EditorWindow).__rimecutEditor;
					if (!editor) throw new Error("Editor unavailable");
					const current = editor.scenes.getActiveScene();
					await editor.scenes.replaceScene({
						replacedSceneId: current.id,
						scene: {
							...current,
							id: crypto.randomUUID(),
							templateMeta: {
								templateId: "e2e-unavailable-template",
								appliedParams: {},
							},
						},
					});
					editor.selection.clearSelection();
					done("ok");
				})().catch((error) => done(String(error)));
			},
		);
		await clearSelection();
		expect(fallback).toBe("ok");
		await browser.waitUntil(
			async () => (await state()).text.includes("Template Scene"),
			{ timeout: 15000 },
		);
		expect((await state()).text).toContain(templateDescription);
		await browser.saveScreenshot(
			join(resultsDirectory, "template-definition-fallback.png"),
		);
	});
});
