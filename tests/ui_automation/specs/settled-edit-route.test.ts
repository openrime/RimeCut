import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
	expectSettledWorkerEdit,
	observeWorkerEdits,
	readWorkerEdits,
} from "../helpers/worker-observer";
import {
	clearAppState,
	MEDIA_IMPORT_BUTTON_SELECTOR,
	clickTestId,
	createProjectAndOpenEditor,
	getTestPlatform,
	importMedia,
	waitForMediaItem,
} from "../helpers/editor";
import { mainElements, waitForSavedProject } from "../helpers/windows-history";

const EDITOR_TIMEOUT = 30000;
const primaryModifier = getTestPlatform() === "macos" ? "Meta" : "Control";

async function waitForTimelineElementCount(count: number, message: string) {
	await browser.waitUntil(
		async () =>
			(await $$('[data-testid="timeline-element"]').getElements()).length ===
			count,
		{ timeout: EDITOR_TIMEOUT, timeoutMsg: message },
	);
}

async function openDesktopProject() {
	await createProjectAndOpenEditor();
	await observeWorkerEdits();
	await clickTestId("assets-tab-media", EDITOR_TIMEOUT);
	await $(MEDIA_IMPORT_BUTTON_SELECTOR).waitForExist({
		timeout: EDITOR_TIMEOUT,
	});
}

async function selectTimelineElement(index: number) {
	const elements = await $$('[data-testid="timeline-element"]');
	if (!elements[index]) {
		throw new Error(`timeline element ${index} was not rendered`);
	}
	// The positioning wrapper has no click handler; native WebDriver clicks
	// the exact node, so target the clip body as the Windows history helper does.
	const body = await elements[index].$("div.size-full.flex-col");
	await body.waitForExist({ timeout: EDITOR_TIMEOUT });
	await body.click();
	await browser.waitUntil(
		async () =>
			(await $('[data-testid="properties-tab-media"]')).isExisting() &&
			(await browser.execute(() => {
				const tab = document.querySelector(
					'[data-testid="properties-tab-media"]',
				);
				const panel = tab?.closest(".panel");
				return panel?.textContent?.includes("test-video.mp4") ?? false;
			})),
		{
			timeout: EDITOR_TIMEOUT,
			timeoutMsg:
				"selected timeline clip did not expose its media properties in the properties panel",
		},
	);
}

async function movePlayheadIntoClip() {
	const playhead = await $('[role="slider"][aria-label="Timeline playhead"]');
	await playhead.waitForExist({ timeout: EDITOR_TIMEOUT });
	await $('[aria-label="Drag playhead"]').click();
	await browser.keys(["ArrowRight", "ArrowRight", "ArrowRight"]);
	await browser.waitUntil(
		async () =>
			(await $('[title="Click to edit time"]').getText()) === "00:00:00:03",
		{
			timeout: EDITOR_TIMEOUT,
			timeoutMsg:
				"timeline playhead did not advance through its keyboard control",
		},
	);
}

async function invokeHistoryShortcut(keys: string[], expectedCount: number) {
	await browser.keys(keys);
	await waitForTimelineElementCount(
		expectedCount,
		`history shortcut ${keys.join("+")} did not produce ${expectedCount} clips`,
	);
}

describe("Desktop edit history contract", () => {
	afterEach(async function () {
		if (this.currentTest?.state !== "failed") return;
		const results = resolve(process.env.RIMECUT_E2E_RESULTS ?? "e2e-results");
		await mkdir(results, { recursive: true });
		try {
			await writeFile(
				resolve(results, "edit-history-worker-trace.failed.json"),
				`${JSON.stringify(await readWorkerEdits(), null, 2)}\n`,
			);
		} catch (error) {
			await writeFile(
				resolve(results, "edit-history-worker-trace.error.txt"),
				String(error),
			);
		}
	});
	beforeEach(async () => {
		const platform = getTestPlatform();
		if (!["windows", "macos", "linux", "web"].includes(platform)) {
			throw new Error(
				`Desktop edit-history contract requires a Windows, macOS, Linux, or Web desktop E2E target; received ${platform}`,
			);
		}
		if (!process.env.RIMECUT_E2E_FIXTURES) {
			throw new Error("RIMECUT_E2E_FIXTURES is not set");
		}
		await clearAppState();
		await browser.execute(() => {
			localStorage.setItem("rimecut-locale", "en");
			document.cookie = "rimecut-locale=en; path=/; SameSite=Lax";
		});
		await openDesktopProject();
	});

	it("keeps a selected split after delete, undo/redo, and reopening", async () => {
		await importMedia(
			"test-video.mp4",
			["windows", "linux"].includes(getTestPlatform()),
		);
		await waitForMediaItem();
		await clickTestId("add-to-timeline", EDITOR_TIMEOUT);
		await waitForTimelineElementCount(
			1,
			"imported video did not enter timeline",
		);

		await selectTimelineElement(0);
		await movePlayheadIntoClip();
		const splitStart = (await readWorkerEdits()).length;
		await $('[aria-label="Split element"]').click();
		await waitForTimelineElementCount(
			2,
			"split did not render two timeline clips",
		);
		await expectSettledWorkerEdit(splitStart, "timeline.batch");

		await selectTimelineElement(1);
		const deleteStart = (await readWorkerEdits()).length;
		await $('[aria-label="Delete element"]').click();
		await waitForTimelineElementCount(
			1,
			"delete did not remove the selected clip",
		);
		await expectSettledWorkerEdit(deleteStart, "timeline.batch");

		await invokeHistoryShortcut([primaryModifier, "z"], 2);
		await invokeHistoryShortcut([primaryModifier, "Shift", "z"], 1);
		await invokeHistoryShortcut([primaryModifier, "z"], 2);

		const results = resolve(process.env.RIMECUT_E2E_RESULTS ?? "e2e-results");
		await mkdir(results, { recursive: true });
		await writeFile(
			resolve(results, "edit-history-worker-trace.json"),
			`${JSON.stringify(await readWorkerEdits(), null, 2)}\n`,
		);
		const saved = await waitForSavedProject((project) => {
			const elements = mainElements(project);
			return (
				elements.length === 2 &&
				elements[0].duration === 12_000 &&
				elements[1].trimStart === 12_000
			);
		});
		const previousTimeOrigin = await browser.execute(
			() => performance.timeOrigin,
		);
		await browser.refresh();
		await browser.waitUntil(
			async () =>
				(await browser.execute(() => performance.timeOrigin)) !==
				previousTimeOrigin,
			{
				timeout: EDITOR_TIMEOUT,
				timeoutMsg: "refresh did not replace the editor document",
			},
		);
		await waitForTimelineElementCount(
			2,
			"reopened project did not restore the undone split timeline",
		);
		await selectTimelineElement(1);
		const reopened = await waitForSavedProject(
			(project) => mainElements(project).length === 2,
		);
		expect(mainElements(reopened)).toEqual(mainElements(saved));
	});
});
