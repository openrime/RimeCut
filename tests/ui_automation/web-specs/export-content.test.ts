import { execFile } from "node:child_process";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { dismissExportDialog } from "../helpers/export-dialog";
import {
	clearAppState,
	clickTestId,
	importMedia,
	MEDIA_IMPORT_BUTTON_SELECTOR,
	waitForMediaItem,
} from "../helpers/editor";

const exec = promisify(execFile);
const root = resolve(import.meta.dirname, "../../..");
const results = resolve(
	process.env.RIMECUT_E2E_RESULTS ?? resolve(root, "e2e-results/web"),
);
const downloads = resolve(results, "downloads");
const fixture = resolve(results, "fixtures/media-core.mp4");

async function clipCount() {
	const elements = await $$('[data-testid="timeline-element"]').getElements();
	return elements.length;
}

async function seek(timecode: string) {
	await $('[title="Click to edit time"]').click();
	await $('input[placeholder^="00:"]').waitForDisplayed({ timeout: 10000 });
	await browser.keys(["Control", "a"]);
	await browser.keys(timecode);
	await browser.keys("Enter");
	await browser.waitUntil(
		async () =>
			(await $('[title="Click to edit time"]').getText()) === timecode,
		{
			timeout: 15000,
			timeoutMsg: `visible playhead did not seek to ${timecode}`,
		},
	);
}
async function previewCenter() {
	return browser.execute(() => {
		const panel = document
			.querySelector('[data-testid="preview-play-pause"]')
			?.closest(".panel");
		const canvas = panel?.querySelector("canvas");
		if (
			!(canvas instanceof HTMLCanvasElement) ||
			canvas.width === 0 ||
			canvas.height === 0
		)
			return null;
		const readback = document.createElement("canvas");
		readback.width = 16;
		readback.height = 16;
		const context = readback.getContext("2d");
		if (!context) throw new Error("2D readback context unavailable");
		context.drawImage(
			canvas,
			canvas.width * 0.45,
			canvas.height * 0.45,
			canvas.width * 0.1,
			canvas.height * 0.1,
			0,
			0,
			16,
			16,
		);
		const pixels = context.getImageData(0, 0, 16, 16).data;
		const mean = [0, 0, 0];
		for (let i = 0; i < pixels.length; i += 4) {
			for (let channel = 0; channel < 3; channel++)
				mean[channel] += pixels[i + channel] / 256;
		}
		return mean;
	});
}
async function openExport() {
	await clickTestId("export-button");
	await $('[data-testid="export-confirm-button"]').waitForEnabled({
		timeout: 30000,
	});
}
async function exportState() {
	return browser.execute(() => ({
		progress: Number(document.body.dataset.testExportMaxProgress ?? 0),
		done: document.body.dataset.testExportDone === "true",
		error:
			document
				.querySelector('[data-testid="export-error-message"]')
				?.textContent?.trim() ?? "",
	}));
}

describe("Public Web preview and export content", () => {
	afterEach(dismissExportDialog);
	before(async () => {
		if (process.env.RIMECUT_E2E_PLATFORM !== "web")
			throw new Error(
				"this download-sink contract requires the pinned Web runner",
			);
		await mkdir(downloads, { recursive: true });
		await exec(
			process.execPath,
			[
				resolve(root, "scripts/product-media.mjs"),
				"generate",
				"--output",
				fixture,
			],
			{ timeout: 120000 },
		);
		await clearAppState();
		await browser.execute(() => {
			localStorage.setItem(
				"rimecut-locale",
				JSON.stringify({ state: { locale: "en" }, version: 0 }),
			);
			document.cookie = "rimecut-locale=en; path=/; SameSite=Lax";
		});
		await browser.url("/projects");
		await $('header button[aria-pressed="true"]').waitForExist({
			timeout: 30000,
		});
		await clickTestId("new-project-button");
		await $(MEDIA_IMPORT_BUTTON_SELECTOR).waitForExist({
			timeout: 30000,
		});
		const previousFixtureRoot = process.env.RIMECUT_E2E_FIXTURES;
		process.env.RIMECUT_E2E_FIXTURES = resolve(results, "fixtures");
		try {
			await importMedia("media-core.mp4");
		} finally {
			if (previousFixtureRoot === undefined)
				delete process.env.RIMECUT_E2E_FIXTURES;
			else process.env.RIMECUT_E2E_FIXTURES = previousFixtureRoot;
		}
		await waitForMediaItem();
		await clickTestId("add-to-timeline");
		await browser.waitUntil(async () => (await clipCount()) === 1, {
			timeout: 30000,
			timeoutMsg: "deterministic media did not enter timeline",
		});
	});

	it("presents source colors at independent seek positions", async () => {
		await seek("00:00:00:00");
		await clickTestId("preview-play-pause");
		await browser.waitUntil(
			async () =>
				(await $('[title="Click to edit time"]').getText()) !== "00:00:00:00",
			{ timeout: 10000, timeoutMsg: "playback did not advance" },
		);
		await clickTestId("preview-play-pause");
		const observations = [];
		for (const [timecode, expected] of [
			["00:00:00:15", [255, 0, 0]],
			["00:00:01:15", [0, 255, 0]],
			["00:00:02:29", [0, 0, 255]],
		] as const) {
			await seek(timecode);
			await browser.waitUntil(
				async () => {
					const sample = await previewCenter();
					return (
						sample !== null &&
						sample.every(
							(channel, index) => Math.abs(channel - expected[index]) <= 32,
						)
					);
				},
				{
					timeout: 30000,
					timeoutMsg: `preview did not present independent ${expected} oracle at ${timecode}`,
				},
			);
			observations.push({ timecode, expected, actual: await previewCenter() });
		}
		await writeFile(
			resolve(results, "preview-content.json"),
			`${JSON.stringify(observations, null, 2)}\n`,
		);
		await browser.saveScreenshot(resolve(results, "preview-content.png"));
	});

	it("reopens persisted media and presents correct pixels for ten fresh sessions", async () => {
		const observations = [];
		for (let round = 0; round < 10; round++) {
			await browser.refresh();
			await browser.waitUntil(async () => (await clipCount()) === 1, {
				timeout: 30000,
				timeoutMsg: `reopen ${round}: persisted timeline missing`,
			});
			await $('[title="Click to edit time"]').waitForExist({ timeout: 30000 });
			await seek("00:00:00:15");
			await browser.waitUntil(
				async () => {
					const sample = await previewCenter();
					return (
						sample !== null &&
						Math.abs(sample[0] - 255) <= 32 &&
						sample[1] <= 32 &&
						sample[2] <= 32
					);
				},
				{
					timeout: 30000,
					timeoutMsg: `reopen ${round}: real decoded red frame missing`,
				},
			);
			observations.push({
				round,
				actual: await previewCenter(),
				url: await browser.getUrl(),
			});
		}
		await writeFile(
			resolve(results, "reopen-content.json"),
			`${JSON.stringify(observations, null, 2)}\n`,
		);
	});

	it("cancels after real progress then reexports actual bytes with correct video and audio", async () => {
		const previous = new Set(await readdir(downloads));
		await openExport();
		await clickTestId("export-confirm-button");
		await browser.waitUntil(
			async () => {
				const state = await exportState();
				if (state.error) throw new Error(state.error);
				if (state.done)
					throw new Error(
						"export finished before progress cancellation boundary",
					);
				return state.progress > 0 && state.progress < 1;
			},
			{
				timeout: 60000,
				interval: 25,
				timeoutMsg: "export never produced cancellable real progress",
			},
		);
		await clickTestId("export-cancel-button");
		await $('[data-testid="export-cancel-button"]').waitForExist({
			reverse: true,
			timeout: 30000,
		});
		expect((await exportState()).done).toBe(false);
		expect(
			(await readdir(downloads)).filter(
				(name) => !previous.has(name) && name.endsWith(".mp4"),
			),
		).toEqual([]);
		await openExport();
		await clickTestId("export-confirm-button");
		await browser.waitUntil(
			async () => {
				const state = await exportState();
				if (state.error) throw new Error(state.error);
				return state.done;
			},
			{ timeout: 120000, timeoutMsg: "same-session reexport did not complete" },
		);
		let output = "";
		await browser.waitUntil(
			async () => {
				const entries = await readdir(downloads);
				const files = entries.filter(
					(name) => !previous.has(name) && name.endsWith(".mp4"),
				);
				if (files.length > 1)
					throw new Error(`multiple successful downloads: ${files}`);
				output = files[0] ?? "";
				return (
					output !== "" && !entries.some((name) => name.endsWith(".crdownload"))
				);
			},
			{
				timeout: 30000,
				timeoutMsg: "actual browser download bytes were not collected",
			},
		);
		const verification = await exec(
			process.execPath,
			[
				resolve(root, "scripts/product-media.mjs"),
				"verify",
				"--input",
				resolve(downloads, output),
				"--expected-width",
				"1920",
				"--expected-height",
				"1080",
				"--expected-audio-sample-rate",
				"44100",
				"--evidence",
				resolve(results, "export-content.json"),
			],
			{ timeout: 120000, maxBuffer: 1024 * 1024 },
		);
		console.log(verification.stdout);
	});

	it("restores visible split/delete history and persists the undone edit", async () => {
		await seek("00:00:01:15");
		await (await $$('[data-testid="timeline-element"]'))[0].click();
		await $('[aria-label="Split element"]').click();
		await browser.waitUntil(async () => (await clipCount()) === 2, {
			timeout: 30000,
			timeoutMsg: "DOM split did not create two clips",
		});
		await (await $$('[data-testid="timeline-element"]'))[1].click();
		await $('[aria-label="Delete element"]').click();
		await browser.waitUntil(async () => (await clipCount()) === 1, {
			timeout: 30000,
			timeoutMsg: "DOM delete did not remove selected clip",
		});
		for (const [keys, count] of [
			[["Control", "z"], 2],
			[["Control", "Shift", "z"], 1],
			[["Control", "z"], 2],
		] as const) {
			await browser.keys([...keys]);
			await browser.waitUntil(async () => (await clipCount()) === count, {
				timeout: 30000,
				timeoutMsg: `DOM history ${keys} did not restore ${count} clips`,
			});
		}
		// Read persisted state directly; production builds expose no writable
		// editor global. Opening the existing store is strictly read-only.
		await browser.waitUntil(
			() =>
				browser.executeAsync((done: (ready: boolean) => void) => {
					const projectId =
						window.location.pathname.match(/^\/editor\/([^/]+)/)?.[1];
					if (!projectId) throw new Error("editor project ID unavailable");
					const request = indexedDB.open("video-editor-projects");
					request.onerror = () => done(false);
					request.onsuccess = () => {
						const database = request.result;
						const read = database
							.transaction("projects", "readonly")
							.objectStore("projects")
							.get(projectId);
						read.onerror = () => {
							database.close();
							done(false);
						};
						read.onsuccess = () => {
							const value: unknown = read.result;
							database.close();
							if (
								!value ||
								typeof value !== "object" ||
								!("scenes" in value) ||
								!Array.isArray(value.scenes)
							)
								return done(false);
							const scene: unknown = value.scenes[0];
							if (!scene || typeof scene !== "object" || !("tracks" in scene))
								return done(false);
							const tracks = scene.tracks;
							if (!tracks || typeof tracks !== "object" || !("main" in tracks))
								return done(false);
							const main = tracks.main;
							if (
								!main ||
								typeof main !== "object" ||
								!("elements" in main) ||
								!Array.isArray(main.elements)
							)
								return done(false);
							done(main.elements.length === 2);
						};
					};
				}),
			{
				timeout: 30000,
				timeoutMsg: "DOM edits did not settle to persisted storage",
			},
		);
		await browser.refresh();
		await browser.waitUntil(async () => (await clipCount()) === 2, {
			timeout: 30000,
			timeoutMsg: "reopened project lost undone split state",
		});
		await (await $$('[data-testid="timeline-element"]'))[1].click();
		await $('[data-testid="properties-tab-media"]').waitForExist({
			timeout: 30000,
		});
		const properties = await browser.execute(
			() =>
				document
					.querySelector('[data-testid="properties-tab-media"]')
					?.closest(".panel")?.textContent ?? "",
		);
		expect(properties).toContain("media-core.mp4");
		await browser.saveScreenshot(resolve(results, "edit-history-reopen.png"));
	});
});
