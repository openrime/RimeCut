import { execFileSync } from "node:child_process";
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
import {
	clickPreviewPlayPause,
	isRgbWithinTolerance,
	readPreviewTimecode,
	seekPreviewTimecode,
	waitForPreviewColor,
	waitForPreviewTimeAtLeast,
	waitForPreviewTimeNear,
} from "../helpers/windows-preview";

const mediaOraclePath = fileURLToPath(
	new URL("../../../scripts/product-media.mjs", import.meta.url),
);
const FIXTURE_NAME = "windows-preview-bt709-colors.mp4";
const RGB_TOLERANCE = 32;
const RED: [number, number, number] = [255, 0, 0];
const BLUE: [number, number, number] = [0, 0, 255];
const ENDPOINT_SECONDS = 2 + 29 / 30;
const resultsDirectory = resolve(
	process.env.RIMECUT_E2E_RESULTS ?? "./e2e-results",
);

async function importPreviewClip(): Promise<void> {
	await importMedia(FIXTURE_NAME, true);
	await waitForMediaItem();
	await addClipToTimeline();
	await $('[data-testid="timeline-element"]').waitForExist({ timeout: 30_000 });
}

async function waitForPersistedPreviewProject(): Promise<void> {
	let last: { persisted: boolean; detail: string } | undefined;
	await browser.waitUntil(
		async () => {
			last = await browser.executeAsync(
				(
					fileName: string,
					done: (state: { persisted: boolean; detail: string }) => void,
				) => {
					const field = (value: unknown, key: string): unknown =>
						typeof value === "object" && value !== null && key in value
							? Reflect.get(value, key)
							: undefined;
					const array = (value: unknown): unknown[] =>
						Array.isArray(value) ? value : [];
					const projectId = window.location.pathname
						.split("/")
						.filter(Boolean)
						.at(-1);
					if (!projectId)
						return done({ persisted: false, detail: "project id missing" });
					const read = (dbName: string, storeName: string, key?: string) =>
						new Promise<unknown>((resolve, reject) => {
							const request = indexedDB.open(dbName);
							request.onupgradeneeded = () => request.transaction?.abort();
							request.onerror = () => reject(request.error);
							request.onsuccess = () => {
								const db = request.result;
								if (!db.objectStoreNames.contains(storeName)) {
									db.close();
									return resolve(null);
								}
								const transaction = db.transaction(storeName, "readonly");
								const query = key
									? transaction.objectStore(storeName).get(key)
									: transaction.objectStore(storeName).getAll();
								query.onerror = () => {
									db.close();
									reject(query.error);
								};
								query.onsuccess = () => {
									db.close();
									resolve(query.result);
								};
							};
						});
					Promise.all([
						read("video-editor-projects", "projects", projectId),
						read(`video-editor-media-${projectId}`, "media-metadata"),
					])
						.then(([rawProject, rawAssets]) => {
							const assets = array(rawAssets);
							const asset = assets.find(
								(candidate) => field(candidate, "name") === fileName,
							);
							const source = field(asset, "source");
							const assetId = field(asset, "id");
							const clips = array(field(rawProject, "scenes")).flatMap(
								(scene) =>
									array(
										field(field(field(scene, "tracks"), "main"), "elements"),
									),
							);
							const matchingClipCount = clips.filter(
								(clip) =>
									field(clip, "type") === "video" &&
									field(clip, "mediaId") === assetId,
							).length;
							done({
								persisted:
									assets.length === 1 &&
									field(source, "kind") === "app-container-path" &&
									typeof field(source, "path") === "string" &&
									matchingClipCount === 1,
								detail: JSON.stringify({
									assets: assets.length,
									source,
									matchingClipCount,
								}),
							});
						})
						.catch((error: unknown) =>
							done({
								persisted: false,
								detail: error instanceof Error ? error.message : String(error),
							}),
						);
				},
				FIXTURE_NAME,
			);
			return last.persisted;
		},
		{
			timeout: 30_000,
			interval: 100,
			timeoutMsg: `project/media persistence did not settle: ${last?.detail ?? "no result"}`,
		},
	);
}

describe("Windows installed Tauri media preview", () => {
	before(async () => {
		if (getTestPlatform() !== "windows") {
			throw new Error(
				`Windows preview E2E requires RIMECUT_E2E_PLATFORM=windows; received ${getTestPlatform()}`,
			);
		}
		const fixtureRoot = process.env.RIMECUT_E2E_FIXTURES;
		if (!fixtureRoot) throw new Error("RIMECUT_E2E_FIXTURES is not set");
		const isTauri = await browser.execute(() =>
			Boolean(
				(window as typeof window & { __TAURI_INTERNALS__?: unknown })
					.__TAURI_INTERNALS__,
			),
		);
		if (!isTauri) {
			throw new Error(
				"Windows preview E2E requires an installed Tauri runtime",
			);
		}

		// The native fixture-path shim resolves only inside the fixture directory
		// inherited by the already-running packaged app. The shared oracle emits a
		// 3-second H.264/AAC BT.709 red/green/blue fixture with finite ffmpeg timeouts.
		execFileSync(
			process.execPath,
			[
				mediaOraclePath,
				"generate",
				"--output",
				join(fixtureRoot, FIXTURE_NAME),
				"--evidence",
				join(resultsDirectory, "windows-preview-bt709-colors.fixture.json"),
			],
			{ timeout: 120_000, windowsHide: true, stdio: "pipe" },
		);
	});

	beforeEach(async () => {
		await clearAppState();
		await browser.execute(() => {
			localStorage.setItem(
				"rimecut-locale",
				JSON.stringify({ state: { locale: "en" }, version: 0 }),
			);
			document.cookie = "rimecut-locale=en; path=/; SameSite=Lax";
		});
		await openNewProject();
	});

	it("renders decoded deterministic BT.709 media pixels in the preview", async () => {
		await importPreviewClip();
		const readback = await waitForPreviewColor(RED, "red fixture frame");

		expect(readback.canvas.width).toBeGreaterThan(0);
		expect(readback.canvas.height).toBeGreaterThan(0);
		expect(isRgbWithinTolerance(readback.pixel, RED, RGB_TOLERANCE)).toBe(true);
	});

	it("advances visible time, seeks the endpoint, and replays decoded media", async () => {
		await importPreviewClip();
		await waitForPreviewColor(RED, "initial red fixture frame");
		const initialTime = await readPreviewTimecode();

		await clickPreviewPlayPause();
		const advancedTime = await waitForPreviewTimeAtLeast(
			initialTime.seconds + 0.25,
		);
		expect(advancedTime.seconds).toBeGreaterThan(initialTime.seconds);
		await clickPreviewPlayPause();

		await seekPreviewTimecode("00:00:03:00");
		await waitForPreviewTimeNear(ENDPOINT_SECONDS);
		const endpointReadback = await waitForPreviewColor(
			BLUE,
			"blue endpoint frame",
		);
		expect(
			isRgbWithinTolerance(endpointReadback.pixel, BLUE, RGB_TOLERANCE),
		).toBe(true);

		await clickPreviewPlayPause();
		let replayTime = await readPreviewTimecode();
		await browser.waitUntil(
			async () => {
				replayTime = await readPreviewTimecode();
				return replayTime.seconds < 0.8;
			},
			{
				timeout: 15_000,
				interval: 50,
				timeoutMsg: "replay did not reset below 0.8s",
			},
		);
		replayTime = await waitForPreviewTimeAtLeast(0.25);
		expect(replayTime.seconds).toBeGreaterThanOrEqual(0.25);
		expect(replayTime.seconds).toBeLessThan(1);
		const replayReadback = await waitForPreviewColor(RED, "red replay frame");
		expect(isRgbWithinTolerance(replayReadback.pixel, RED, RGB_TOLERANCE)).toBe(
			true,
		);
		await clickPreviewPlayPause();
	});

	it("restores imported media and decoded preview pixels after reopening", async () => {
		await importPreviewClip();
		await waitForPreviewColor(RED, "red fixture frame before reopening");
		await waitForPersistedPreviewProject();

		await browser.refresh();
		await waitForMediaItem();
		await $('[data-testid="timeline-element"]').waitForExist({
			timeout: 30_000,
		});
		const reopenedReadback = await waitForPreviewColor(
			RED,
			"red fixture frame after reopening",
		);
		expect(
			isRgbWithinTolerance(reopenedReadback.pixel, RED, RGB_TOLERANCE),
		).toBe(true);
	});
});
