import {
	clearAppState,
	clickTestId,
	createProjectAndOpenEditor,
	isMobileLayout,
} from "../helpers/editor";

describe("RimeCut Smoke Test", () => {
	before(async () => {
		await clearAppState();
	});

	it("should load the application", async () => {
		const url = await browser.getUrl();
		expect(url).toMatch(
			/^(?:http:\/\/(?:tauri\.localhost|127\.0\.0\.1:\d+)|tauri:\/\/localhost)/,
		);
	});

	it("should have a visible body element", async () => {
		const body = await $("body");
		await expect(body).toBeExisting();
	});

	it("should have Tauri IPC available", async () => {
		const hasTauri = await browser.execute(() => {
			return (
				typeof (
					window as typeof window & {
						__TAURI_INTERNALS__?: unknown;
					}
				).__TAURI_INTERNALS__ !== "undefined"
			);
		});
		expect(hasTauri).toBe(true);
	});

	it("should create a project and open the editor", async () => {
		await createProjectAndOpenEditor();
	});

	it("should reserve the full left column for the agent panel", async () => {
		if (await isMobileLayout()) return;

		const layout = await browser.execute(() => {
			const agentColumn = document.querySelector<HTMLElement>(
				'[data-testid="desktop-agent-panel"]',
			);
			const agentPanel = agentColumn?.firstElementChild;
			const toolsHeader = document.querySelector<HTMLElement>(
				'[data-testid="desktop-tools-header"]',
			);
			const assetsPanel = document.querySelector<HTMLElement>(
				'[data-testid="desktop-assets-panel"]',
			);
			const projectMenu = document.querySelector<HTMLElement>(
				'[data-testid="project-menu-trigger"]',
			);

			if (
				!agentColumn ||
				!agentPanel ||
				!toolsHeader ||
				!assetsPanel ||
				!projectMenu
			) {
				return null;
			}

			const agentColumnRect = agentColumn.getBoundingClientRect();
			const agentPanelRect = agentPanel.getBoundingClientRect();
			const agentColumnStyle = getComputedStyle(agentColumn);
			const headerRect = toolsHeader.getBoundingClientRect();
			const assetsRect = assetsPanel.getBoundingClientRect();

			return {
				agentTop: agentPanelRect.top,
				agentContentTop:
					agentColumnRect.top + Number.parseFloat(agentColumnStyle.paddingTop),
				agentBottom: agentPanelRect.bottom,
				agentContentBottom:
					agentColumnRect.bottom -
					Number.parseFloat(agentColumnStyle.paddingBottom),
				headerBottom: headerRect.bottom,
				headerLeft: headerRect.left,
				headerRight: headerRect.right,
				assetsTop: assetsRect.top,
				assetsLeft: assetsRect.left,
				assetsRight: assetsRect.right,
				projectMenuLabel: projectMenu.getAttribute("aria-label"),
			};
		});

		expect(layout).not.toBeNull();
		expect(
			Math.abs((layout?.agentTop ?? 0) - (layout?.agentContentTop ?? 0)),
		).toBeLessThanOrEqual(1);
		expect(
			Math.abs((layout?.agentBottom ?? 0) - (layout?.agentContentBottom ?? 0)),
		).toBeLessThanOrEqual(1);
		expect(layout?.assetsTop).toBeGreaterThanOrEqual(layout?.headerBottom ?? 0);
		expect(
			Math.abs((layout?.headerLeft ?? 0) - (layout?.assetsLeft ?? 0)),
		).toBeLessThanOrEqual(1);
		expect(
			Math.abs((layout?.headerRight ?? 0) - (layout?.assetsRight ?? 0)),
		).toBeLessThanOrEqual(1);
		expect(layout?.projectMenuLabel).toMatch(
			/menu|menü|menú|メニュー|菜单|選單/i,
		);
	});

	it("should render export as a highlighted header icon button", async () => {
		if (await isMobileLayout()) return;

		const controls = await browser.execute(() => {
			const exportButton = document.querySelector<HTMLElement>(
				'[data-testid="export-button"]',
			);
			const projectMenu = document.querySelector<HTMLElement>(
				'[data-testid="project-menu-trigger"]',
			);
			if (!exportButton || !projectMenu) return null;

			const exportRect = exportButton.getBoundingClientRect();
			const menuRect = projectMenu.getBoundingClientRect();
			const exportStyle = getComputedStyle(exportButton);
			const primaryProbe = document.createElement("div");
			primaryProbe.className = "bg-primary";
			document.body.append(primaryProbe);
			const primaryBackgroundColor =
				getComputedStyle(primaryProbe).backgroundColor;
			primaryProbe.remove();

			return {
				exportWidth: exportRect.width,
				exportHeight: exportRect.height,
				menuWidth: menuRect.width,
				menuHeight: menuRect.height,
				label: exportButton.getAttribute("aria-label"),
				backgroundColor: exportStyle.backgroundColor,
				primaryBackgroundColor,
			};
		});

		expect(controls).not.toBeNull();
		expect(controls?.exportWidth).toBe(32);
		expect(controls?.exportHeight).toBe(32);
		expect(controls?.menuWidth).toBe(32);
		expect(controls?.menuHeight).toBe(32);
		expect(controls?.backgroundColor).toBe(controls?.primaryBackgroundColor);

		await clickTestId("export-button");
		const confirmExport = await $('[data-testid="export-confirm-button"]');
		await expect(confirmExport).toBeDisplayed();
		expect(controls?.label).toBe(await confirmExport.getText());
	});
});
