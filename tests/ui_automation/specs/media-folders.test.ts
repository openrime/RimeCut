import {
	clearAppState,
	MEDIA_IMPORT_BUTTON_SELECTOR,
	openNewProject,
} from "../helpers/editor";

const managerSelector = '[data-testid="media-file-browser"]';
const nameSelector = (name: string) =>
	`${managerSelector} .chonky-gridFileEntryName[title="${name}"]`;

async function waitForFolderIdle() {
	await browser.waitUntil(
		() =>
			browser.execute(
				(selector: string) =>
					document.querySelector(selector)?.getAttribute("aria-busy") ===
					"false",
				managerSelector,
			),
		{ timeout: 30000, timeoutMsg: "media folder transaction did not finish" },
	);
}

async function createFolder(name: string) {
	await $(`${managerSelector} button[title="New folder"]`).click();
	const input = await $("input.chonky-renameInput");
	await input.waitForDisplayed();
	await input.setValue(name);
	await browser.keys("Enter");
	await $(nameSelector(name)).waitForDisplayed();
	await waitForFolderIdle();
}

describe("Media file manager", () => {
	before(async () => {
		await clearAppState();
		await browser.setCookies({
			name: "rimecut-locale",
			value: "en",
			path: "/",
		});
		await browser.execute(() => {
			localStorage.setItem("rimecut-locale", "en");
		});
		await openNewProject();
		await $(managerSelector).waitForDisplayed();
	});

	it("uses native icon controls, folder cards, navigation, search and cancellable inline rename", async () => {
		const createButton = await $(
			`${managerSelector} button[title="New folder"]`,
		);
		expect(await createButton.getText()).toBe("");
		const importButton = await $(MEDIA_IMPORT_BUTTON_SELECTOR);
		expect(await importButton.getText()).toBe("");
		expect(await importButton.getAttribute("title")).toBe("Import");
		const importPrecedesCreate = await browser.execute(
			(importSel: string, createSel: string) => {
				const importEl = document.querySelector(importSel);
				const createEl = document.querySelector(createSel);
				if (!importEl || !createEl) return false;
				return (
					Boolean(
						importEl.compareDocumentPosition(createEl) &
							Node.DOCUMENT_POSITION_FOLLOWING,
					) &&
					importEl.getBoundingClientRect().left <
						createEl.getBoundingClientRect().left
				);
			},
			MEDIA_IMPORT_BUTTON_SELECTOR,
			`${managerSelector} button[title="New folder"]`,
		);
		expect(importPrecedesCreate).toBe(true);
		const importIconClass =
			(await importButton
				.$('[data-testid="media-import-icon"]')
				.getAttribute("class")) ?? "";
		expect(importIconClass).toContain("lucide-import");
		expect(importIconClass).not.toContain("lucide-upload");
		for (const title of ["Actions", "Options"]) {
			const menuButton = await $(
				`${managerSelector} .chonky-menuBarButton[title="${title}"]`,
			);
			expect(await menuButton.getText()).toBe("");
			expect(await menuButton.getAttribute("title")).toBe(title);
		}
		expect(
			await $$(`${managerSelector} .chonky-toolbar button[title="Rename"]`),
		).toHaveLength(0);
		await createFolder("Travel");
		await $(nameSelector("Travel")).doubleClick();
		await $(
			`${managerSelector} .chonky-breadcrumbs [title="Travel"]`,
		).waitForDisplayed();
		await createFolder("Japan");
		await $(nameSelector("Japan")).click();
		await browser.keys("F2");
		await $("input.chonky-renameInput").setValue("Tokyo");
		await browser.keys("Enter");
		await $(nameSelector("Tokyo")).waitForDisplayed();
		await waitForFolderIdle();
		await $(nameSelector("Tokyo")).click();
		await browser.keys("F2");
		await $("input.chonky-renameInput").setValue("Cancelled name");
		await browser.keys("Escape");
		await $(nameSelector("Tokyo")).waitForDisplayed();
		expect(await $$(nameSelector("Cancelled name"))).toHaveLength(0);
		const search = await $(
			`${managerSelector} input[placeholder="Search assets"]`,
		);
		await search.setValue("No match");
		await browser.waitUntil(
			async () => (await $$(nameSelector("Tokyo"))).length === 0,
		);
		await $(`${managerSelector} button[title="Clear search"]`).click();
		await $(nameSelector("Tokyo")).waitForDisplayed();
		await $(`${managerSelector} button[title="Up one folder"]`).click();
		await $(nameSelector("Travel")).waitForDisplayed();
		await $(`${managerSelector} button[title="Back"]`).click();
		await $(nameSelector("Tokyo")).waitForDisplayed();
		await $(`${managerSelector} button[title="Forward"]`).click();
		await $(nameSelector("Travel")).waitForDisplayed();
		await $(`${managerSelector} button[title="Switch to tree view"]`).click();
		await $(`${managerSelector} .chonky-listFileEntry`).waitForDisplayed();
		const expandTravel = await $(
			`${managerSelector} button[title="Expand Travel"]`,
		);
		await expandTravel.waitForDisplayed();
		expect(await expandTravel.getAttribute("aria-expanded")).toBe("false");
		expect(
			await $$(`${managerSelector} .chonky-listFileEntryName[title="Tokyo"]`),
		).toHaveLength(0);
		await expandTravel.click();
		const collapseTravel = await $(
			`${managerSelector} button[title="Collapse Travel"]`,
		);
		await collapseTravel.waitForDisplayed();
		expect(await collapseTravel.getAttribute("aria-expanded")).toBe("true");
		await $(
			`${managerSelector} .chonky-listFileEntryName[title="Tokyo"]`,
		).waitForDisplayed();
		await collapseTravel.click();
		await browser.waitUntil(
			async () =>
				(
					await $$(
						`${managerSelector} .chonky-listFileEntryName[title="Tokyo"]`,
					)
				).length === 0,
		);
		await $(`${managerSelector} button[title="Switch to grid view"]`).click();
		await $(nameSelector("Travel")).waitForDisplayed();
		const deleteButton = await $(
			`${managerSelector} button[title="Delete selected"]`,
		);
		if (!(await deleteButton.isEnabled()))
			await $(nameSelector("Travel")).click();
		expect(await deleteButton.getText()).toBe("");
		await deleteButton.click();
		await $(nameSelector("Tokyo")).waitForDisplayed();
		expect(await $$(nameSelector("Travel"))).toHaveLength(0);
	});

	it("restores the saved sort direction after reopening the project", async () => {
		const options = `${managerSelector} button[title="Options"]`;
		await $(options).click();
		await $('.chonky-menu [role="menuitem"]*=Duration').click();
		await $(options).click();
		await $('.chonky-menu [role="menuitem"]*=Duration').click();
		expect(
			await browser.execute(
				() =>
					JSON.parse(localStorage.getItem("assets-panel") ?? "{}").state
						?.mediaSortOrder,
			),
		).toBe("desc");
		await browser.refresh();
		await $(managerSelector).waitForDisplayed();
		await waitForFolderIdle();
		await $(options).click();
		await $(".chonky-menu svg.lucide-arrow-down").waitForDisplayed();
		expect(
			await browser.execute(
				() =>
					JSON.parse(localStorage.getItem("assets-panel") ?? "{}").state
						?.mediaSortOrder,
			),
		).toBe("desc");
		await browser.keys("Escape");
	});
});
