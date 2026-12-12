import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	addClipToTimeline,
	clearAppState,
	clickTestId,
	importMedia,
	openNewProject,
	waitForMediaItem,
} from "../helpers/editor";

const resultsDirectory = resolve(
	process.env.RIMECUT_E2E_RESULTS || "./e2e-results",
);

interface SceneSwitchState {
	readonly currentSceneId: string;
	readonly mainSceneId: string;
	readonly runtimeError: string;
	readonly timelineElements: number;
}

describe("Scene switch preview regression", () => {
	before(async function (this: Mocha.Context) {
		if (!process.env.RIMECUT_EXTERNAL_FIXTURE_ROOT) {
			// Canonical fixtures are external media that never enters the
			// repository; hosts without the fixture root skip this suite
			// instead of failing the pipeline.
			this.skip();
		}
		await clearAppState();
		await openNewProject();
		await browser.execute(() => {
			document.body.dataset.e2eRuntimeError = "";
			const record = (value: unknown) => {
				const message = value instanceof Error ? value.message : String(value);
				if (
					/InvalidStateError|source image could not be decoded/i.test(message)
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
			const originalError = console.error.bind(console);
			console.error = (...values: unknown[]) => {
				for (const value of values) record(value);
				originalError(...values);
			};
		});
	});

	it("enters a template scene, plays preview, returns, and replays without decode errors", async () => {
		await clickTestId("scenes-view-trigger");
		await clickTestId("new-scene-button");
		await $('[data-testid="new-scene-name-input"]').setValue("Preview scene");
		await clickTestId("create-scene-button");
		await browser.keys(["Escape"]);
		await importMedia("hero8.mp4");
		await waitForMediaItem();
		await addClipToTimeline();
		await clickTestId("scenes-view-trigger");
		await clickTestId("scene-item-main");
		await browser.keys(["Escape"]);
		const mainSceneId = await browser.execute(
			() =>
				document
					.querySelector('[data-testid="scene-selector"]')
					?.getAttribute("data-current-scene-id") || "",
		);
		expect(mainSceneId).not.toBe("");
		await clickTestId("scenes-view-trigger");
		await clickTestId("scene-add-to-main");
		await $('[data-testid="timeline-template-clip"]').waitForExist({
			timeout: 10000,
		});
		await browser.keys(["Escape"]);
		await browser.pause(300);
		const dispatched = await browser.execute(() => {
			const clip = document.querySelector<HTMLElement>(
				'[data-testid="timeline-template-clip"]',
			);
			if (!clip) return false;
			return clip.dispatchEvent(
				new MouseEvent("dblclick", {
					bubbles: true,
					cancelable: true,
					view: window,
				}),
			);
		});
		expect(dispatched).toBe(true);
		await browser.waitUntil(
			async () =>
				(await $('[data-testid="scene-selector"]').getAttribute(
					"data-current-scene-id",
				)) !== mainSceneId,
			{ timeout: 10000, timeoutMsg: "template scene did not become active" },
		);
		await browser.keys(["Space"]);
		await browser.pause(1000);
		await browser.keys(["Space"]);
		await clickTestId("scene-main-breadcrumb");
		await browser.waitUntil(
			async () =>
				(await $('[data-testid="scene-selector"]').getAttribute(
					"data-current-scene-id",
				)) === mainSceneId,
			{ timeout: 10000, timeoutMsg: "main scene did not become active" },
		);
		await browser.keys(["Space"]);
		await browser.pause(1000);
		await browser.keys(["Space"]);
		const state = (await browser.execute(
			(expectedMainSceneId: string) => ({
				currentSceneId:
					document
						.querySelector('[data-testid="scene-selector"]')
						?.getAttribute("data-current-scene-id") || "",
				mainSceneId: expectedMainSceneId,
				runtimeError: document.body.dataset.e2eRuntimeError || "",
				timelineElements: document.querySelectorAll(
					'[data-testid="timeline-element"]',
				).length,
			}),
			mainSceneId,
		)) as SceneSwitchState;
		mkdirSync(resultsDirectory, { recursive: true });
		await browser.saveScreenshot(
			join(resultsDirectory, "scene-switch-preview-replay.png"),
		);
		writeFileSync(
			join(resultsDirectory, "scene-switch-preview-state.json"),
			`${JSON.stringify(state, null, 2)}\n`,
		);
		expect(state.runtimeError).toBe("");
		expect(state.currentSceneId).toBe(state.mainSceneId);
		expect(state.timelineElements).toBeGreaterThanOrEqual(1);
	});
});
