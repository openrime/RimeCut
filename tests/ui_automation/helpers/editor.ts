import { readFileSync } from "node:fs";
import { join } from "node:path";

export const MEDIA_IMPORT_BUTTON_SELECTOR =
	'[data-testid="media-file-browser"] .chonky-toolbar button:has([data-testid="media-import-icon"])';

export function getTestPlatform(): string {
	if (process.env.RIMECUT_E2E_PLATFORM) {
		return process.env.RIMECUT_E2E_PLATFORM;
	}
	if (process.platform === "win32") return "windows";
	if (process.platform === "darwin") return "macos";
	return process.platform;
}

export function mediaImportTransport({
	fixture,
	externalFixtureRoot = process.env.RIMECUT_EXTERNAL_FIXTURE_ROOT,
	platform = getTestPlatform(),
}: {
	fixture: string;
	externalFixtureRoot?: string;
	platform?: string;
}): { kind: "bytes" } | { kind: "http"; url: string } {
	if (externalFixtureRoot) {
		return {
			kind: "http",
			url: `/test-fixtures/${encodeURIComponent(fixture)}`,
		};
	}
	void platform;
	return { kind: "bytes" };
}

export async function clearAppState() {
	await browser.execute(() => {
		localStorage.clear();
		sessionStorage.clear();
		localStorage.setItem("rimecut-storage-persist-dismissed", "true");
	});
}

type EditorSurface = "mobile" | "desktop";

type ProjectCreationWindow = Window & {
	__rimecutProjectCreation?: { errors: string[]; dispose(): void };
};

async function getEditorSurface(): Promise<EditorSurface> {
	// Cold debug hosts (native GPU init + headless session acquisition) can take
	// far longer than 30 s on first project open; E2E runs can raise this.
	const override = Number(process.env.RIMECUT_E2E_EDITOR_READY_TIMEOUT_MS);
	const timeout =
		Number.isFinite(override) && override > 0
			? override
			: getTestPlatform() === "android"
				? 60000
				: 30000;
	try {
		return await browser.waitUntil(
			async () => {
				const state = await browser.execute(() => ({
					mobile:
						document.querySelector(
							'[data-testid="mobile-assets-button"], [data-testid="mobile-properties-button"]',
						) !== null,
					desktop:
						document.querySelector(
							'[data-testid^="assets-tab-"], [data-testid^="properties-tab-"]',
						) !== null,
				}));
				if (state.mobile) return "mobile";
				if (state.desktop) return "desktop";
				return false;
			},
			{
				timeout,
				timeoutMsg: "editor layout controls did not render",
			},
		);
	} catch (error) {
		let diagnostic = "unavailable";
		try {
			diagnostic = JSON.stringify(
				await browser.execute(() => ({
					href: window.location.href,
					readyState: document.readyState,
					innerWidth: window.innerWidth,
					clientWidth: document.documentElement?.clientWidth ?? 0,
					mediaMobile: window.matchMedia("(max-width: 1023px)").matches,
					testIds: Array.from(document.querySelectorAll("[data-testid]"))
						.slice(0, 40)
						.map((element) => element.getAttribute("data-testid")),
					bodyText: document.body?.innerText?.slice(0, 500) ?? "",
				})),
			);
		} catch {
			// Preserve the original wait failure when the WebView is unavailable.
		}
		throw new Error(
			`editor layout controls did not render: ${diagnostic}; ${String(error)}`,
		);
	}
}

export async function isMobileLayout(): Promise<boolean> {
	return (await getEditorSurface()) === "mobile";
}

export async function clickTestId(
	testId: string,
	timeout = getTestPlatform() === "android" ? 30000 : 15000,
): Promise<void> {
	if (getTestPlatform() === "android") {
		await browser.waitUntil(
			() =>
				browser.execute(
					(id: string) =>
						document.querySelector(`[data-testid="${id}"]`) !== null,
					testId,
				),
			{
				timeout,
				timeoutMsg: `element [data-testid="${testId}"] not found within ${timeout}ms`,
			},
		);
		await browser.execute((id: string) => {
			document.querySelector<HTMLElement>(`[data-testid="${id}"]`)?.click();
		}, testId);
		return;
	}

	const element = await $(`[data-testid="${testId}"]`);
	await element.waitForExist({ timeout });
	await element.click();
}

export async function ensureAssetsSheet() {
	if (!(await isMobileLayout())) return;
	const timeout = getTestPlatform() === "android" ? 60000 : 30000;
	await clickTestId("mobile-assets-button", timeout);
	await browser.pause(600);
}

export async function ensurePropertiesSheet() {
	if (!(await isMobileLayout())) return;
	const timeout = getTestPlatform() === "android" ? 60000 : 30000;
	await clickTestId("mobile-properties-button", timeout);
	await browser.pause(600);
}

export async function createProjectAndOpenEditor() {
	const previousDocument = await browser.execute(() => {
		const marker = crypto.randomUUID();
		document.documentElement.dataset.e2eNavigationMarker = marker;
		return marker;
	});
	await browser.url("/projects");
	const navTimeout = getTestPlatform() === "android" ? 60000 : 30000;
	// Tauri navigation returns before the old document unloads. A matching URL
	// and readyState can still describe that old page, so require its replacement.
	// Check readiness and dispatch one click in the same browser turn.
	await browser.waitUntil(
		() =>
			browser.execute((previousDocument: string) => {
				if (
					!document.documentElement ||
					document.documentElement.dataset.e2eNavigationMarker ===
						previousDocument ||
					location.pathname !== "/projects" ||
					document.readyState !== "complete"
				)
					return false;
				const button = document.querySelector<HTMLButtonElement>(
					'[data-testid="new-project-button"]',
				);
				if (!button || button.disabled) return false;
				const bounds = button.getBoundingClientRect();
				if (bounds.width <= 0 || bounds.height <= 0) return false;
				const hit = document.elementFromPoint(
					bounds.left + bounds.width / 2,
					bounds.top + bounds.height / 2,
				);
				if (!hit || !button.contains(hit)) return false;
				const target = window as ProjectCreationWindow;
				if (target.__rimecutProjectCreation) return true;
				const errors: string[] = [];
				const onError = (event: ErrorEvent) => errors.push(event.message);
				const onRejection = (event: PromiseRejectionEvent) =>
					errors.push(String(event.reason));
				window.addEventListener("error", onError);
				window.addEventListener("unhandledrejection", onRejection);
				target.__rimecutProjectCreation = {
					errors,
					dispose() {
						window.removeEventListener("error", onError);
						window.removeEventListener("unhandledrejection", onRejection);
						delete target.__rimecutProjectCreation;
					},
				};
				button.click();
				return true;
			}, previousDocument),
		{
			timeout: navTimeout,
			interval: 100,
			timeoutMsg:
				"new projects document did not expose an enabled, unobstructed new-project control",
		},
	);
	try {
		await browser.waitUntil(
			() =>
				browser.execute(
					() =>
						/\/editor\/[^/]+/.test(location.pathname) ||
						Boolean(
							(window as ProjectCreationWindow).__rimecutProjectCreation?.errors
								.length,
						),
				),
			{
				timeout: navTimeout,
				timeoutMsg: "new project did not navigate to the editor",
			},
		);
		const errors = await browser.execute(
			() =>
				(window as ProjectCreationWindow).__rimecutProjectCreation?.errors ??
				[],
		);
		if (errors.length)
			throw new Error(`project creation failed: ${errors.join("; ")}`);
	} catch (error) {
		let diagnostic = "WebView unavailable";
		try {
			diagnostic = JSON.stringify(
				await browser.execute(() => ({
					href: location.href,
					readyState: document.readyState,
					visibility: document.visibilityState,
					focused: document.hasFocus(),
					button: document.querySelector('[data-testid="new-project-button"]')
						?.outerHTML,
					text: document.body.innerText.slice(0, 1500),
					errors:
						(window as ProjectCreationWindow).__rimecutProjectCreation
							?.errors ?? [],
				})),
			);
		} catch {
			// Keep the original navigation failure if its document disappeared.
		}
		throw new Error(
			`new project did not navigate after one click: ${diagnostic}; ${String(error)}`,
		);
	} finally {
		try {
			await browser.execute(() =>
				(window as ProjectCreationWindow).__rimecutProjectCreation?.dispose(),
			);
		} catch {
			// A lost document already released its listeners; preserve the primary error.
		}
	}
}

export async function openNewProject() {
	await createProjectAndOpenEditor();
	const navTimeout = getTestPlatform() === "android" ? 60000 : 30000;
	if (await isMobileLayout()) {
		await ensureAssetsSheet();
	}
	await clickTestId("assets-tab-media", navTimeout);
	if (getTestPlatform() === "android") {
		await browser.waitUntil(
			() =>
				browser.execute(
					(selector: string) => document.querySelector(selector) !== null,
					MEDIA_IMPORT_BUTTON_SELECTOR,
				),
			{
				timeout: navTimeout,
				timeoutMsg: "media file manager import control not found",
			},
		);
	} else {
		const importBtn = await $(MEDIA_IMPORT_BUTTON_SELECTOR);
		await importBtn.waitForExist({ timeout: 30000 });
	}
	await browser.pause(2000);
}

export async function importMedia(
	fixture: string,
	useNativeFixturePath = getTestPlatform() === "linux",
) {
	const fixtureRoot = process.env.RIMECUT_E2E_FIXTURES;
	if (!fixtureRoot) throw new Error("RIMECUT_E2E_FIXTURES is not set");
	const transport = mediaImportTransport({ fixture });
	const result =
		!useNativeFixturePath && transport.kind === "http"
			? await browser.executeAsync(
					async (
						fileName: string,
						url: string,
						done: (value: string) => void,
					) => {
						try {
							const response = await fetch(url);
							if (!response.ok)
								throw new Error(`fixture fetch failed: ${response.status}`);
							const file = new File([await response.arrayBuffer()], fileName, {
								type: "video/mp4",
							});
							const input = document.querySelector<HTMLInputElement>(
								'[data-testid="media-import-input"]',
							);
							if (!input) throw new Error("no file input found");
							const transfer = new DataTransfer();
							transfer.items.add(file);
							input.files = transfer.files;
							input.dispatchEvent(new Event("change", { bubbles: true }));
							done("ok");
						} catch (error) {
							done(
								`error: ${error instanceof Error ? error.message : String(error)}`,
							);
						}
					},
					fixture,
					transport.url,
				)
			: await browser.execute(
					(
						fileName: string,
						fileBase64: string,
						nativeFixturePath: boolean,
					) => {
						try {
							const bytes = fileBase64
								? Uint8Array.from(atob(fileBase64), (c) => c.charCodeAt(0))
								: new Uint8Array();
							const file = new File([bytes], fileName, {
								type: nativeFixturePath
									? "application/x-rimecut-e2e-native-path"
									: "video/mp4",
							});
							const input = document.querySelector<HTMLInputElement>(
								'[data-testid="media-import-input"]',
							);
							if (!input) throw new Error("no file input found");
							const transfer = new DataTransfer();
							transfer.items.add(file);
							input.files = transfer.files;
							input.dispatchEvent(new Event("change", { bubbles: true }));
							return "ok";
						} catch (error) {
							return `error: ${error instanceof Error ? error.message : String(error)}`;
						}
					},
					fixture,
					useNativeFixturePath
						? ""
						: readFileSync(join(fixtureRoot, fixture)).toString("base64"),
					useNativeFixturePath,
				);
	if (result !== "ok") throw new Error(`importMedia failed: ${result}`);
}

export async function suppressDownloadDialog() {
	await browser.execute(() => {
		document.body.dataset.testSuppressDownload = "true";
	});
}

export async function waitForMediaItem(timeout = 30000) {
	const effectiveTimeout =
		getTestPlatform() === "android" ? Math.max(timeout, 60000) : timeout;
	await browser.waitUntil(
		() =>
			browser.execute(
				() =>
					document.querySelectorAll('[data-testid^="media-item-"]').length > 0,
			),
		{
			timeout: effectiveTimeout,
			timeoutMsg: "Media item did not appear in panel",
		},
	);
}

export async function addClipToTimeline() {
	const found = await browser.execute(() => {
		const btn = document.querySelector(
			'[data-testid="add-to-timeline"]',
		) as HTMLElement | null;
		if (btn) {
			btn.click();
			return true;
		}
		return false;
	});
	if (!found) {
		throw new Error("add-to-timeline button not found");
	}
	await browser.waitUntil(
		async () => {
			if (getTestPlatform() === "android")
				return browser.execute(
					() =>
						document.querySelectorAll('[data-testid="timeline-element"]')
							.length > 0,
				);
			const clips = await $$('[data-testid="timeline-element"]');
			return (await clips.length) > 0;
		},
		{
			timeout: getTestPlatform() === "android" ? 60000 : 10000,
			timeoutMsg: "Clip did not appear in timeline after adding",
		},
	);
}

export async function clickTimelineClip() {
	await clickTestId(
		"timeline-element",
		getTestPlatform() === "android" ? 60000 : 15000,
	);
	await browser.pause(500);
	if (await isMobileLayout()) {
		await ensurePropertiesSheet();
	}
}
