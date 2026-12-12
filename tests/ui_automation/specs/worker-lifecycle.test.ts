import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	addClipToTimeline,
	clearAppState,
	getTestPlatform,
	importMedia,
	openNewProject,
	waitForMediaItem,
} from "../helpers/editor";
import { waitForMacWindowPreviewColor } from "../helpers/mac-window-capture";
import {
	seekPreviewTimecode,
	waitForPreviewScreenshotColor,
} from "../helpers/windows-preview";

const resultsDirectory = resolve(
	process.env.RIMECUT_E2E_RESULTS || "./e2e-results",
);

describe("Worker dispose WebView lifecycle", () => {
	before(async () => {
		await clearAppState();
		await openNewProject();
		await browser.execute(() => {
			document.body.dataset.e2eRuntimeError = "";
			const record = (value: unknown) => {
				const message = value instanceof Error ? value.message : String(value);
				if (
					/worker|surface|compositor|session|disposed|invalidstate/i.test(
						message,
					)
				) {
					document.body.dataset.e2eRuntimeError = message;
				}
			};
			window.addEventListener("error", (event) =>
				record(event.error ?? event.message),
			);
			window.addEventListener("unhandledrejection", (event) =>
				record(event.reason),
			);
		});
	});

	it("renders and seeks on the main-thread preview surface", async function () {
		// Temporarily disabled on macOS by request: the CI runner has no
		// Screen Recording permission. Keep the dispose/reopen case enabled.
		if (getTestPlatform() === "macos") {
			this.skip();
			return;
		}
		await importMedia("e2e_red.png", getTestPlatform() === "windows");
		await waitForMediaItem();
		await addClipToTimeline();

		const previewToggleFound = await browser.execute(() => {
			const panel = Array.from(
				document.querySelectorAll<HTMLElement>(".panel"),
			).find((candidate) =>
				candidate.querySelector('[data-testid="preview-play-pause"]'),
			);
			const toggle = panel?.querySelector<HTMLButtonElement>(
				"button[aria-pressed]",
			);
			if (!toggle || toggle.disabled) return false;
			toggle.click();
			return true;
		});
		expect(previewToggleFound).toBe(true);
		await browser.waitUntil(
			() =>
				browser.execute(() => {
					const panel = Array.from(
						document.querySelectorAll<HTMLElement>(".panel"),
					).find((candidate) =>
						candidate.querySelector('[data-testid="preview-play-pause"]'),
					);
					return (
						panel
							?.querySelector("button[aria-pressed]")
							?.getAttribute("aria-pressed") === "true"
					);
				}),
			{
				timeout: 15_000,
				timeoutMsg: "scope monitor did not switch the preview surface",
			},
		);

		// Packaged macOS WebView snapshots return WKErrorUnknown and a GPU canvas
		// cannot be read back through drawImage, so sample the real WindowServer
		// capture of the app window there; the red-pixel assertion is unchanged.
		const readPresented =
			getTestPlatform() === "macos"
				? waitForMacWindowPreviewColor
				: waitForPreviewScreenshotColor;

		await readPresented([255, 0, 0], "red preview frame");

		await seekPreviewTimecode("00:00:01:00");
		await readPresented([255, 0, 0], "red frame after a paused manual seek");
	});

	it("disposes the first editor session before reopening a fresh editor session", async () => {
		const previousUrl = await browser.getUrl();
		// Reuse the document-marker check and atomic ready/click sequence.
		// On Tauri, navigation can report /projects before replacing its document.
		await openNewProject();
		expect(await browser.getUrl()).not.toBe(previousUrl);
		await browser.waitUntil(
			async () =>
				/\/editor\/[^/]+/.test(new URL(await browser.getUrl()).pathname),
			{
				timeout: 30000,
				timeoutMsg: "fresh editor did not open",
			},
		);
		await browser.waitUntil(
			async () =>
				await browser.execute(
					() =>
						!document.body.innerText.includes("Loading project") &&
						document.querySelectorAll("canvas").length > 0,
				),
			{
				timeout: 30000,
				timeoutMsg: "fresh editor did not finish loading with a preview canvas",
			},
		);
		const state = await browser.execute(() => ({
			url: window.location.href,
			runtimeError: document.body.dataset.e2eRuntimeError || "",
			previewCanvas: document.querySelectorAll("canvas").length,
			loadingText: document.body.innerText.includes("Loading project"),
		}));
		mkdirSync(resultsDirectory, { recursive: true });
		try {
			await browser.saveScreenshot(
				join(resultsDirectory, "worker-lifecycle-reopen.png"),
			);
		} catch (error) {
			writeFileSync(
				join(resultsDirectory, "worker-lifecycle-reopen-screenshot-error.txt"),
				String(error),
			);
		}
		writeFileSync(
			join(resultsDirectory, "worker-lifecycle-reopen-state.json"),
			`${JSON.stringify(state, null, 2)}\n`,
		);
		expect(state.url).toMatch(/\/editor\/[^/]+/);
		expect(state.runtimeError).toBe("");
		expect(state.previewCanvas).toBeGreaterThan(0);
		expect(state.loadingText).toBe(false);
	});
});
