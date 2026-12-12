import type { EditorCore } from "../../../apps/web/src/core";
import { copyFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	addClipToTimeline,
	clearAppState,
	getTestPlatform,
	importMedia,
	openNewProject,
	waitForMediaItem,
} from "../helpers/editor";

// Sample the displayed window screenshot: an imported thumbnail alone must not
// satisfy this check, and reading the screenshot also works with offscreen GPU canvases.
async function previewCenterPixel(): Promise<number[]> {
	const screenshot = await browser.takeScreenshot();
	return browser.executeAsync(
		(base64: string, done: (pixel: number[]) => void) => {
			const preview = document.querySelector('[aria-label="Preview canvas"]');
			if (!preview) return done([]);
			const bounds = preview.getBoundingClientRect();
			const image = new Image();
			image.onerror = () => done([]);
			image.onload = () => {
				const canvas = document.createElement("canvas");
				canvas.width = image.naturalWidth;
				canvas.height = image.naturalHeight;
				const context = canvas.getContext("2d");
				if (!context) return done([]);
				context.drawImage(image, 0, 0);
				const x = Math.floor(
					((bounds.left + bounds.width / 2) * image.naturalWidth) /
						window.innerWidth,
				);
				const y = Math.floor(
					((bounds.top + bounds.height / 2) * image.naturalHeight) /
						window.innerHeight,
				);
				done(Array.from(context.getImageData(x, y, 1, 1).data));
			};
			image.src = `data:image/png;base64,${base64}`;
		},
		screenshot,
	);
}

function isRed(pixel: number[]): boolean {
	return pixel.length === 4 && pixel[0] > 180 && pixel[1] < 70 && pixel[2] < 70;
}

describe("Native PNG timeline rendering", () => {
	before(async function (this: Mocha.Context) {
		if (getTestPlatform() === "macos") {
			this.skip();
			return;
		}
		if (!["windows", "macos", "linux"].includes(getTestPlatform())) {
			this.skip();
			return;
		}
		const fixtureRoot = process.env.RIMECUT_E2E_FIXTURES;
		if (!fixtureRoot) throw new Error("RIMECUT_E2E_FIXTURES is not set");
		const source = fileURLToPath(
			new URL("../fixtures/e2e_red.png", import.meta.url),
		);
		const destination = join(fixtureRoot, "e2e_red.png");
		if (resolve(source) !== resolve(destination))
			copyFileSync(source, destination);
		await clearAppState();
		await openNewProject();
		await browser.execute(() => {
			const errors: string[] = [];
			const originalError = console.error.bind(console);
			const originalWarn = console.warn.bind(console);
			const record = (args: unknown[]) => {
				errors.push(
					args
						.map((arg) =>
							arg instanceof Error
								? `${arg.name}: ${arg.message}`
								: String(arg),
						)
						.join(" "),
				);
				document.body.dataset.e2eImageErrors = JSON.stringify(
					errors.slice(-20),
				);
			};
			console.error = (...args: unknown[]) => {
				record(args);
				originalError(...args);
			};
			console.warn = (...args: unknown[]) => {
				record(args);
				originalWarn(...args);
			};
		});
	});

	it("shows native-path PNG pixels in the timeline preview and after reopening", async () => {
		await importMedia("e2e_red.png", true);
		await waitForMediaItem();
		await addClipToTimeline();
		await browser.waitUntil(async () => isRed(await previewCenterPixel()), {
			timeout: 30000,
			timeoutMsg:
				"Native PNG was imported but its red pixels were absent from the preview",
		});
		expect(isRed(await previewCenterPixel())).toBe(true);
		const saved = await browser.executeAsync(
			(done: (result: string) => void) => {
				const editor = (
					window as typeof window & { __rimecutEditor?: EditorCore }
				).__rimecutEditor;
				if (!editor) return done("Editor is unavailable");
				editor.save.flush().then(
					() => done("saved"),
					(error: unknown) => done(String(error)),
				);
			},
		);
		expect(saved).toBe("saved");

		await browser.refresh();
		await $('[data-testid="timeline-element"]').waitForExist({
			timeout: 30000,
		});
		await browser.waitUntil(async () => isRed(await previewCenterPixel()), {
			timeout: 30000,
			timeoutMsg:
				"Reopened native PNG timeline did not restore the rendered image",
		});
		expect(isRed(await previewCenterPixel())).toBe(true);
	});
});
