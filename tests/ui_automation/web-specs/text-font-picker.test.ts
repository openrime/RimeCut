import { resolve } from "node:path";

import {
	clearAppState,
	clickTestId,
	importMedia,
	openNewProject,
	waitForMediaItem,
} from "../helpers/editor";

const EDITOR_TIMEOUT = 30_000;

const screenshotPath = resolve(
	process.env.RIMECUT_E2E_RESULTS ?? "e2e-results",
	"text-font-picker.png",
);

type PersistedFontState = { textFont: string | null; maskFont: string | null };

async function readPersistedFonts(): Promise<PersistedFontState> {
	return browser.executeAsync((done: (state: PersistedFontState) => void) => {
		const projectId = decodeURIComponent(
			location.pathname.split("/").pop() ?? "",
		);
		const request = indexedDB.open("video-editor-projects");
		request.onerror = () => done({ textFont: null, maskFont: null });
		request.onsuccess = () => {
			const db = request.result;
			if (!db.objectStoreNames.contains("projects")) {
				db.close();
				done({ textFont: null, maskFont: null });
				return;
			}
			const get = db
				.transaction("projects", "readonly")
				.objectStore("projects")
				.get(projectId);
			get.onerror = () => {
				db.close();
				done({ textFont: null, maskFont: null });
			};
			get.onsuccess = () => {
				const elements: Record<string, unknown>[] = [];
				const visit = (value: unknown) => {
					if (Array.isArray(value)) {
						value.forEach(visit);
						return;
					}
					if (!value || typeof value !== "object") return;
					const record = value as Record<string, unknown>;
					if (
						typeof record.id === "string" &&
						typeof record.type === "string" &&
						typeof record.startTime === "number" &&
						typeof record.params === "object"
					) {
						elements.push(record);
					}
					Object.values(record).forEach(visit);
				};
				visit(get.result);
				const textElement = elements.find((element) => element.type === "text");
				const textMask = elements
					.flatMap((element) =>
						Array.isArray(element.masks) ? element.masks : [],
					)
					.find(
						(mask) =>
							typeof mask === "object" &&
							mask !== null &&
							(mask as Record<string, unknown>).type === "text",
					);
				const fontFrom = (value: unknown) => {
					if (!value || typeof value !== "object") return null;
					const family = (value as Record<string, unknown>).fontFamily;
					return typeof family === "string" ? family : null;
				};
				const maskParams =
					typeof textMask === "object" && textMask !== null
						? (textMask as Record<string, unknown>).params
						: null;
				db.close();
				done({
					textFont: fontFrom(textElement?.params),
					maskFont: fontFrom(maskParams),
				});
			};
		};
	});
}

async function waitForFontState(
	key: keyof PersistedFontState,
	value: string,
): Promise<void> {
	await browser.waitUntil(
		async () => (await readPersistedFonts())[key] === value,
		{
			timeout: EDITOR_TIMEOUT,
			timeoutMsg: `saved ${key} did not become ${value}`,
		},
	);
}

async function clickButtonByText(text: string): Promise<void> {
	await browser.waitUntil(
		() =>
			browser.execute(
				(label: string) =>
					Array.from(document.querySelectorAll("button")).some(
						(button) =>
							button.textContent?.trim() === label &&
							!button.disabled &&
							button.getClientRects().length > 0,
					),
				text,
			),
		{
			timeout: EDITOR_TIMEOUT,
			timeoutMsg: `button with text ${JSON.stringify(text)} did not become ready`,
		},
	);
	for (const button of await $$("button").getElements()) {
		if (
			(await button.getText()).trim() === text &&
			(await button.isDisplayed())
		) {
			await button.click();
			return;
		}
	}
	throw new Error(`button with text ${JSON.stringify(text)} was not found`);
}

async function searchFontPickerFor(family: string): Promise<void> {
	const input = await $('input[placeholder^="Search"]');
	await input.click();
	await browser.keys(["Control", "a"]);
	await browser.keys(["Backspace"]);
	await browser.waitUntil(async () => (await input.getValue()) === "", {
		timeout: EDITOR_TIMEOUT,
		timeoutMsg: "font search did not clear",
	});
	await input.addValue(family);
	await browser.waitUntil(async () => (await input.getValue()) === family, {
		timeout: EDITOR_TIMEOUT,
		timeoutMsg: `font search did not update to ${family}`,
	});
}

async function selectTimelineElement(index: number): Promise<void> {
	const element = (await $$('[data-testid="timeline-element"]').getElements())[
		index
	];
	if (!element) throw new Error(`timeline element ${index} was not found`);
	await element.click();
}

async function selectTimelineElementWithText(text: string): Promise<void> {
	let index = -1;
	await browser.waitUntil(
		async () => {
			index = await browser.execute(
				(needle: string) =>
					Array.from(
						document.querySelectorAll('[data-testid="timeline-element"]'),
					).findIndex((element) => element.textContent?.includes(needle)),
				text,
			);
			return index >= 0;
		},
		{
			timeout: EDITOR_TIMEOUT,
			timeoutMsg: `timeline element containing ${JSON.stringify(text)} was not found`,
		},
	);
	await selectTimelineElement(index);
}

describe("Text font picker", () => {
	before(async () => {
		if (process.env.RIMECUT_E2E_PLATFORM !== "web")
			throw new Error("text font picker smoke requires the Web runner");
		await clearAppState();
		await browser.execute(() => {
			localStorage.setItem(
				"rimecut-locale",
				JSON.stringify({ state: { locale: "en" }, version: 0 }),
			);
			// biome-ignore lint/suspicious/noDocumentCookie: Keep the locale cookie aligned with the SSR route.
			document.cookie = "rimecut-locale=en; path=/; SameSite=Lax";
		});
		await openNewProject();
		await importMedia("test-video.mp4");
		await waitForMediaItem();
		await clickTestId("add-to-timeline");
		await browser.waitUntil(
			async () => (await $$('[data-testid="timeline-element"]')).length === 1,
			{
				timeout: EDITOR_TIMEOUT,
				timeoutMsg: "test video did not enter the timeline",
			},
		);
	});

	it("searches and commits one text font edit while preserving Mask font picking", async () => {
		await selectTimelineElement(0);
		await clickTestId("properties-tab-masks");
		await clickButtonByText("Text");
		await clickButtonByText("Arial");
		await searchFontPickerFor("Helvetica");
		await $('button[aria-label="Helvetica"]').waitForExist({ timeout: 10_000 });
		await $('button[aria-label="Helvetica"]').click();
		await waitForFontState("maskFont", "Helvetica");

		await clickTestId("assets-tab-text");
		await clickTestId("add-to-timeline");
		await browser.waitUntil(
			async () => (await $$('[data-testid="timeline-element"]')).length === 2,
			{
				timeout: EDITOR_TIMEOUT,
				timeoutMsg: "text element did not enter the timeline",
			},
		);
		await selectTimelineElementWithText("Default text");
		await clickTestId("properties-tab-text");
		await clickButtonByText("Arial");
		await searchFontPickerFor("Inter");
		await $('button[aria-label="Inter"]').waitForExist({ timeout: 10_000 });
		expect((await $$('button[aria-label="Inter"]').getElements()).length).toBe(
			1,
		);
		await $('button[aria-label="Inter"]').click();
		await waitForFontState("textFont", "Inter");

		await selectTimelineElementWithText("Default text");
		await browser.keys(["Control", "z"]);
		await waitForFontState("textFont", "Arial");
		await selectTimelineElementWithText("Default text");
		await browser.keys(["Control", "Shift", "z"]);
		await waitForFontState("textFont", "Inter");
		await browser.refresh();
		await $('[data-testid="timeline-element"]').waitForExist({
			timeout: EDITOR_TIMEOUT,
		});
		await selectTimelineElementWithText("Default text");
		await clickTestId("properties-tab-text");
		await browser.waitUntil(
			async () =>
				browser.execute(() =>
					Array.from(document.querySelectorAll("button")).some(
						(button) => button.textContent?.trim() === "Inter",
					),
				),
			{
				timeout: 10_000,
				timeoutMsg: "saved text font was not restored in the property field",
			},
		);
		expect(await readPersistedFonts()).toEqual({
			textFont: "Inter",
			maskFont: "Helvetica",
		});
		await browser.saveScreenshot(screenshotPath);
	});

	it("keeps fallback families searchable and selectable when the entire atlas fails", async () => {
		await browser.url("/projects");
		await $('[data-testid="new-project-button"]').waitForExist({
			timeout: EDITOR_TIMEOUT,
		});
		await browser.execute(() => {
			const original = window.fetch;
			Object.assign(window, {
				__fontPickerRestoreFetch: () => {
					window.fetch = original;
				},
			});
			window.fetch = (input, init) => {
				const url = input instanceof Request ? input.url : String(input);
				return url.includes("/fonts/font-atlas.json")
					? Promise.reject(new TypeError("Font atlas unavailable"))
					: original(input, init);
			};
		});
		try {
			await clickTestId("new-project-button");
			await clickTestId("assets-tab-text");
			await clickTestId("add-to-timeline");
			await selectTimelineElementWithText("Default text");
			await clickTestId("properties-tab-text");
			await clickButtonByText("Arial");
			const retry = await $("button=Retry");
			await retry.waitForExist({ timeout: 10_000 });

			for (const family of [
				"Inter",
				"Noto Sans",
				"Roboto",
				"Arial",
				"Helvetica",
			]) {
				await searchFontPickerFor(family);
				const row = await $(`button[aria-label="${family}"]`);
				await row.waitForExist({ timeout: 10_000 });
				expect(await row.getText()).toBe(family);
			}
			await $('button[aria-label="Helvetica"]').click();
			await waitForFontState("textFont", "Helvetica");
			await browser.keys(["Control", "z"]);
			await waitForFontState("textFont", "Arial");
			await browser.keys(["Control", "Shift", "z"]);
			await waitForFontState("textFont", "Helvetica");
			await clickButtonByText("Helvetica");
			await searchFontPickerFor("Inter");
			await browser.execute(() => {
				const state = window as typeof window & {
					__fontPickerRestoreFetch: () => void;
				};
				state.__fontPickerRestoreFetch();
			});
			await clickButtonByText("Retry");
			await browser.waitUntil(
				async () =>
					browser.execute(() => {
						const row = document.querySelector('button[aria-label="Inter"]');
						return Array.from(row?.querySelectorAll("div") ?? []).some(
							(element) => element.style.maskImage.includes("font-chunk-"),
						);
					}),
				{ timeout: 10_000, timeoutMsg: "Retry did not restore font sprites" },
			);
		} finally {
			await browser.execute(() => {
				const state = window as typeof window & {
					__fontPickerRestoreFetch?: () => void;
				};
				state.__fontPickerRestoreFetch?.();
				delete state.__fontPickerRestoreFetch;
			});
		}
	});
});
