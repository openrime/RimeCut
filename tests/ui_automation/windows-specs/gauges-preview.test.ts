import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { EditorCore } from "../../../apps/web/src/core";
import { dismissExportDialog } from "../helpers/export-dialog";
import {
	clearAppState,
	clickTestId,
	createProjectAndOpenEditor,
	getTestPlatform,
	importMedia,
	waitForMediaItem,
} from "../helpers/editor";
import { generateGaugeFixture } from "../helpers/gauge-fixture";

const results = resolve(process.env.RIMECUT_E2E_RESULTS ?? "./e2e-results");
const fixtures = resolve(results, "gauge-fixtures");
const width = 128;
const height = 72;
const timelineClip = '[data-testid="timeline-element"]';

async function openFixture(
	sensors: Parameters<typeof generateGaugeFixture>[1],
	nativePath = false,
) {
	await mkdir(fixtures, { recursive: true });
	// Tauri resolves native fixtures by basename in the host's fixture root.
	const fixtureDirectory = nativePath
		? fixtures
		: await mkdtemp(resolve(fixtures, `${sensors}-`));
	const fixture = generateGaugeFixture(fixtureDirectory, sensors);
	await clearAppState();
	await createProjectAndOpenEditor();
	await $('[data-testid="media-import-input"]').waitForExist({
		timeout: 45_000,
	});
	const previous = process.env.RIMECUT_E2E_FIXTURES;
	process.env.RIMECUT_E2E_FIXTURES = fixtureDirectory;
	try {
		await importMedia(fixture, nativePath);
	} finally {
		if (previous === undefined) delete process.env.RIMECUT_E2E_FIXTURES;
		else process.env.RIMECUT_E2E_FIXTURES = previous;
	}
	await waitForMediaItem();
	await clickTestId("add-to-timeline");
	await waitClipCount(1);
}

async function waitClipCount(count: number) {
	await browser.waitUntil(
		async () => (await $$(timelineClip).getElements()).length === count,
		{
			timeout: 20000,
			timeoutMsg: `Unexpected number of timeline clips (expected ${count})`,
		},
	);
}

async function seek(timecode: string) {
	await $('[title="Click to edit time"]').click();
	await $('input[placeholder^="00:"]').waitForDisplayed({ timeout: 10000 });
	await browser.execute((value) => {
		const input = document.querySelector<HTMLInputElement>(
			'input[placeholder^="00:"]',
		);
		const setter = Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set;
		if (!input || !setter)
			throw new Error("Editable timecode input is missing");
		setter.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	}, timecode);
	await browser.execute(() => {
		document.querySelector('input[placeholder^="00:"]')?.dispatchEvent(
			new KeyboardEvent("keydown", {
				key: "Enter",
				code: "Enter",
				bubbles: true,
				cancelable: true,
			}),
		);
	});
	await browser.waitUntil(
		() =>
			browser.execute(
				(value) =>
					document.querySelector('[title="Click to edit time"]')
						?.textContent === value,
				timecode,
			),
		{ timeout: 10_000, timeoutMsg: `Playhead did not reach ${timecode}` },
	);
}

async function openGaugeCards() {
	await clickTestId("assets-tab-stickers");
	const tab = $('[role="tab"][id$="-trigger-gauges"]');
	await tab.waitForDisplayed({ timeout: 15000 });
	await browser.execute(() => {
		const gauges = document.querySelector(
			'[role="tab"][id$="-trigger-gauges"]',
		);
		if (gauges?.getAttribute("data-state") !== "active") {
			gauges?.dispatchEvent(
				new MouseEvent("mousedown", { bubbles: true, button: 0 }),
			);
		}
	});
	await $('[data-testid="gauge-card-motion-attitude"]').waitForExist({
		timeout: 15000,
	});
}

async function addGauge(id: string) {
	await browser.execute((gaugeId) => {
		const button = document.querySelector<HTMLButtonElement>(
			`[data-testid="gauge-card-${CSS.escape(gaugeId)}"] [data-testid="add-to-timeline"]`,
		);
		if (!button || button.disabled)
			throw new Error(`Add-to-timeline button unavailable for ${gaugeId}`);
		button.click();
	}, id);
	await waitClipCount(2);
}

async function removeGauge() {
	// Adding a gauge selects it. Remove it before testing another widget at the
	// same position so one layer can never satisfy another layer's oracle.
	await browser.execute(() => {
		document.body.dispatchEvent(
			new KeyboardEvent("keydown", {
				key: "Delete",
				code: "Delete",
				bubbles: true,
				cancelable: true,
			}),
		);
	});
	await waitClipCount(1);
}

async function selectPropertiesTab(name: string) {
	const tab = await $(`[data-testid="properties-tab-${name}"]`);
	await tab.waitForDisplayed({ timeout: 15000 });
	if ((await tab.getAttribute("aria-pressed")) !== "true") {
		await tab.click();
	}
}

async function expectMotionState(expected: string) {
	await selectPropertiesTab("data");
	const status = $('[data-testid="motion-gauge-status"]');
	await browser.waitUntil(
		async () => (await status.getAttribute("data-state")) === expected,
		{
			timeout: 20000,
			timeoutMsg: `Motion gauge status did not become ${expected}`,
		},
	);
}

async function toggleStabilization() {
	await browser.execute(() => {
		const label = [
			...document.querySelectorAll<HTMLElement>(
				'[data-testid="timeline-element"] span',
			),
		].find((element) => element.textContent?.trim() === "gauge-imu.mp4");
		if (!label) throw new Error("Bound source clip label is missing");
		label.click();
	});
	await selectPropertiesTab("gyro-stabilizer");
	const toggle = $('[role="switch"]');
	await toggle.waitForDisplayed({ timeout: 15000 });
	const checked = await toggle.getAttribute("aria-checked");
	await toggle.click();
	await browser.waitUntil(
		async () => (await toggle.getAttribute("aria-checked")) !== checked,
		{ timeout: 10000, timeoutMsg: "Source stabilization was not toggled" },
	);
}

async function selectMotionGauge() {
	await browser.execute(() => {
		const icon = document.querySelector<HTMLElement>(
			'[data-testid="timeline-element"] img[src="/gauges/motion-attitude.svg"]',
		);
		if (!icon) throw new Error("Motion gauge clip is missing");
		icon.click();
	});
}

async function dropGauge(id: string) {
	await browser.execute((gaugeId) => {
		const source = document.querySelector(
			`[data-testid="gauge-card-${gaugeId}"] [draggable="true"]`,
		);
		const timeline = document.querySelector('section[aria-label="Timeline"]');
		const clip = timeline?.querySelector('[data-testid="timeline-element"]');
		if (!source || !timeline || !clip)
			throw new Error("Gauge drag surface is missing");
		const rect = clip.getBoundingClientRect();
		const dataTransfer = new DataTransfer();
		const coordinates = { clientX: rect.left + 8, clientY: rect.top - 4 };
		source.dispatchEvent(
			new DragEvent("dragstart", {
				bubbles: true,
				cancelable: true,
				dataTransfer,
			}),
		);
		timeline.dispatchEvent(
			new DragEvent("dragover", {
				bubbles: true,
				cancelable: true,
				dataTransfer,
				...coordinates,
			}),
		);
		timeline.dispatchEvent(
			new DragEvent("drop", {
				bubbles: true,
				cancelable: true,
				dataTransfer,
				...coordinates,
			}),
		);
		source.dispatchEvent(
			new DragEvent("dragend", { bubbles: true, dataTransfer }),
		);
	}, id);
	await waitClipCount(2);
}

function axisPixels(rgb: ArrayLike<number>) {
	const axes = [0, 0, 0];
	for (let index = 0; index < rgb.length; index += 3) {
		for (let channel = 0; channel < 3; channel++) {
			const value = rgb[index + channel];
			if (
				value > 120 &&
				value > rgb[index + ((channel + 1) % 3)] * 1.65 &&
				value > rgb[index + ((channel + 2) % 3)] * 1.65
			)
				axes[channel]++;
		}
	}
	return axes;
}
function changedPixels(first: ArrayLike<number>, second: ArrayLike<number>) {
	let changed = 0;
	for (let i = 0; i < first.length; i += 3)
		if (
			Math.abs(first[i] - second[i]) +
				Math.abs(first[i + 1] - second[i + 1]) +
				Math.abs(first[i + 2] - second[i + 2]) >
			100
		)
			changed++;
	return changed;
}

async function previewPixels() {
	return browser.execute(
		(w, h) => {
			const canvas = document
				.querySelector('[data-testid="preview-play-pause"]')
				?.closest(".panel")
				?.querySelector("canvas");
			if (!canvas?.width || !canvas.height) return [];
			const capture = document.createElement("canvas");
			capture.width = w;
			capture.height = h;
			const ctx = capture.getContext("2d");
			if (!ctx) throw new Error("Unable to sample preview canvas");
			ctx.drawImage(
				canvas,
				canvas.width / 4,
				0,
				canvas.width / 2,
				canvas.height,
				0,
				0,
				w,
				h,
			);
			const rgba = ctx.getImageData(0, 0, w, h).data;
			return Array.from(rgba).filter((_, index) => index % 4 !== 3);
		},
		width,
		height,
	);
}

async function waitForPixels(
	label: string,
	check: (pixels: number[]) => boolean,
) {
	let pixels: number[] = [];
	await browser.waitUntil(
		async () => {
			pixels = await previewPixels();
			return pixels.length > 0 && check(pixels);
		},
		{ timeout: 20000, timeoutMsg: label, interval: 150 },
	);
	return pixels;
}

async function exportGaugeFrames() {
	const downloads = resolve(results, "downloads");
	await mkdir(downloads, { recursive: true });
	const before = new Set(await readdir(downloads));
	await clickTestId("export-button");
	await clickTestId("export-confirm-button", 30000);
	let output: string | undefined;
	await browser.waitUntil(
		async () => {
			const error = await browser.execute(
				() =>
					document.querySelector('[data-testid="export-error-message"]')
						?.textContent,
			);
			if (error) throw new Error(error);
			const files = await readdir(downloads);
			output = files.find((name) => !before.has(name) && name.endsWith(".mp4"));
			return !!output && !files.some((name) => name.endsWith(".crdownload"));
		},
		{ timeout: 90000, timeoutMsg: "Gauge export produced no MP4" },
	);
	if (!output) throw new Error("Missing gauge export file");
	const frames = decodeGaugeFrames(resolve(downloads, output));
	if (await $('[role="dialog"]').isDisplayed()) await browser.keys("Escape");
	return frames;
}

function decodeGaugeFrames(outputPath: string) {
	const readFrame = (time: number) =>
		execFileSync(
			process.env.FFMPEG_PATH ?? "ffmpeg",
			[
				"-v",
				"error",
				"-ss",
				String(time),
				"-i",
				outputPath,
				"-frames:v",
				"1",
				"-vf",
				"crop=iw/2:ih:iw/4:0,scale=128:72",
				"-pix_fmt",
				"rgb24",
				"-f",
				"rawvideo",
				"pipe:1",
			],
			{ windowsHide: true, timeout: 30000 },
		);
	const first = readFrame(0.5);
	const second = readFrame(2.5);
	expect(first.length).toBe(width * height * 3);
	expect(second.length).toBe(first.length);
	return [first, second] as const;
}

function decodedVideoFrameCount(path: string): number {
	return Number(
		execFileSync(
			process.env.FFPROBE_PATH ?? "ffprobe",
			[
				"-v",
				"error",
				"-select_streams",
				"v:0",
				"-count_frames",
				"-show_entries",
				"stream=nb_read_frames",
				"-of",
				"csv=p=0",
				path,
			],
			{ encoding: "utf8", windowsHide: true, timeout: 30_000 },
		).trim(),
	);
}

interface NativeFixtureExport {
	success: boolean;
	data?: string;
	error?: string;
	progress: number;
}

async function exportNativeFixture(label: string, cancel = false) {
	const result = await browser.executeAsync(
		(cancelExport, done: (result: NativeFixtureExport) => void) => {
			const run = async (): Promise<NativeFixtureExport> => {
				const editor = (window as Window & { __rimecutEditor?: EditorCore })
					.__rimecutEditor;
				if (!editor) throw new Error("Tauri editor automation is unavailable");
				const { project } = editor;
				const operation = project.export({
					options: {
						format: "mp4",
						quality: "balanced",
						fps: { numerator: 30, denominator: 1 },
						includeAudio: false,
						resolutionHeight: 360,
					},
				});
				let progress = 0;
				if (cancelExport) {
					const deadline = performance.now() + 15_000;
					while (
						project.getExportState().isExporting &&
						performance.now() < deadline
					) {
						progress = project.getExportState().progress;
						if (progress > 0) break;
						await new Promise((complete) => setTimeout(complete, 5));
					}
					project.cancelExport();
				}
				const output = await operation;
				try {
					if (!output.output)
						return { success: output.success, error: output.error, progress };
					const bytes = new Uint8Array(
						await (await output.output.toBlob()).arrayBuffer(),
					);
					let binary = "";
					for (let offset = 0; offset < bytes.length; offset += 32_768) {
						binary += String.fromCharCode(
							...bytes.subarray(offset, offset + 32_768),
						);
					}
					return { success: output.success, data: btoa(binary), progress };
				} finally {
					await output.output?.close();
					project.clearExportState();
				}
			};
			void run().then(done, (error) =>
				done({ success: false, error: String(error), progress: 0 }),
			);
		},
		cancel,
	);
	if (cancel) {
		expect(result.success).toBe(false);
		expect(result.progress).toBeGreaterThan(0);
		expect(result.progress).toBeLessThan(1);
		return;
	}
	if (!result.success || !result.data)
		throw new Error(`${label}: ${result.error}`);
	const path = resolve(results, `${label}.mp4`);
	await writeFile(path, Buffer.from(result.data, "base64"));
	return path;
}

if (process.env.RIMECUT_E2E_NATIVE_EXPORT === "1") {
	describe("Windows Native MP4 exports", () => {
		it("exports native and gauged MP4s and recovers after Pool cancellation", async () => {
			const nativeLog = process.env.RIMECUT_E2E_NATIVE_EXPORT_LOG;
			if (!nativeLog) throw new Error("Missing native export timing log path");
			const presentedNativeFrames = async () =>
				(await readFile(nativeLog, "utf8")).match(
					/\[win-timing\] present_prev=/g,
				)?.length ?? 0;
			await browser.setTimeout({ script: 90_000 });
			await openFixture("imu", true);
			await browser.waitUntil(
				() =>
					browser.execute(() => {
						const editor = (window as Window & { __rimecutEditor?: EditorCore })
							.__rimecutEditor;
						return editor?.media
							.getAssets()
							.some(
								(asset) =>
									asset.gyro?.hasImu &&
									asset.source.kind === "app-container-path",
							);
					}),
				{
					timeout: 30_000,
					timeoutMsg: "Native path and telemetry fixture were not opened",
				},
			);
			const nativeFramesBeforeExport = await presentedNativeFrames();
			const barePath = await exportNativeFixture("native-bare");
			if (!barePath) throw new Error("Missing native MP4 output");
			expect(decodedVideoFrameCount(barePath)).toBe(120);
			// The redirected Tauri log may still be draining after export resolves.
			await browser.waitUntil(
				async () =>
					(await presentedNativeFrames()) - nativeFramesBeforeExport >= 120,
				{
					timeout: 10_000,
					interval: 100,
					timeoutMsg: "Native export did not log all 120 frame presentations",
				},
			);
			expect((await presentedNativeFrames()) - nativeFramesBeforeExport).toBe(
				120,
			);
			for (const frame of decodeGaugeFrames(barePath)) {
				expect(frame[0]).toBeGreaterThan(25);
				expect(frame[0]).toBeLessThan(80);
			}
			await openGaugeCards();
			for (const [id, status] of [
				["motion-attitude", "ready"],
				["motion-relative", "relativeReady"],
			] as const) {
				await seek("00:00:00:00");
				if (id === "motion-relative") {
					await dropGauge(id);
					await toggleStabilization();
					await selectMotionGauge();
				} else {
					await addGauge(id);
				}
				await seek("00:00:02:15");
				await expectMotionState(status);
				const path = await exportNativeFixture(id);
				if (!path) throw new Error(`Missing ${id} MP4 output`);
				expect(decodedVideoFrameCount(path)).toBeGreaterThanOrEqual(120);
				const [first, second] = decodeGaugeFrames(path);
				for (const pixels of [first, second]) {
					expect(
						axisPixels(pixels).filter((count) => count > 3).length,
					).toBeGreaterThan(1);
				}
				expect(changedPixels(first, second)).toBeGreaterThan(12);
				await removeGauge();
			}
			await openFixture("imu");
			await exportNativeFixture("pool-cancelled", true);
			const poolPath = await exportNativeFixture("pool-retry");
			if (!poolPath) throw new Error("Missing Pool retry MP4 output");
			expect(decodedVideoFrameCount(poolPath)).toBe(120);
			decodeGaugeFrames(poolPath);
		});
	});
}

describe("Timeline gauge presentation", () => {
	afterEach(dismissExportDialog);
	it("renders motion and relative stabilization through the shared editor", async () => {
		await openFixture("imu");
		await openGaugeCards();
		await addGauge("motion-attitude");
		await seek("00:00:00:15");
		const first = await waitForPixels(
			"No attitude axes on IMU-only video",
			(pixels) => axisPixels(pixels).filter((count) => count > 3).length >= 2,
		);
		await expectMotionState("ready");
		await seek("00:00:02:15");
		const second = await waitForPixels(
			"Attitude did not change after seek",
			(pixels) =>
				axisPixels(pixels).filter((count) => count > 3).length >= 2 &&
				changedPixels(first, pixels) > 12,
		);
		await seek("00:00:00:15");
		await waitForPixels(
			"Reverse seek did not restore attitude",
			(pixels) => changedPixels(first, pixels) <= 6,
		);
		await writeFile(
			resolve(results, "gauge-motion.json"),
			JSON.stringify({ first: axisPixels(first), second: axisPixels(second) }),
		);
		if (getTestPlatform() === "web") {
			const [firstFrame, secondFrame] = await exportGaugeFrames();
			for (const pixels of [firstFrame, secondFrame])
				expect(
					axisPixels(pixels).filter((count) => count > 3).length,
				).toBeGreaterThan(1);
			expect(changedPixels(firstFrame, secondFrame)).toBeGreaterThan(12);
		}
		await removeGauge();
		await addGauge("gauge-speed");
		await selectPropertiesTab("data");
		await $('[data-testid="gauge-source-data-missing"]').waitForDisplayed({
			timeout: 15000,
		});
		await removeGauge();
		await dropGauge("motion-relative");
		await seek("00:00:02:15");
		await expectMotionState("stabilizationDisabled");
		await waitForPixels(
			"Relative gauge drew axes without stabilization",
			(pixels) => axisPixels(pixels).every((count) => count === 0),
		);
		await toggleStabilization();
		await selectMotionGauge();
		await expectMotionState("relativeReady");
		await waitForPixels(
			"No relative stabilization axes were rendered",
			(pixels) => axisPixels(pixels).filter((count) => count > 3).length >= 2,
		);
	});

	it("samples GPS gauges at the selected source time", async () => {
		await openFixture("imu-and-gps");
		await seek("00:00:00:15");
		const background = await waitForPixels(
			"Gray source frame not visible",
			(pixels) => pixels[0] > 25 && pixels[0] < 80,
		);
		await openGaugeCards();
		for (const id of [
			"gauge-speed",
			"metric-big",
			"gauge-grade",
			"gauge-compass",
		]) {
			await seek("00:00:00:15");
			await addGauge(id);
			const first = await waitForPixels(
				`${id} did not render`,
				(pixels) => changedPixels(background, pixels) > 15,
			);
			await seek("00:00:02:15");
			await waitForPixels(
				`${id} did not react to new GPS samples`,
				(pixels) => changedPixels(first, pixels) > 9,
			);
			if (id === "gauge-speed" && getTestPlatform() === "web") {
				const [firstFrame, secondFrame] = await exportGaugeFrames();
				expect(changedPixels(background, firstFrame)).toBeGreaterThan(15);
				expect(changedPixels(firstFrame, secondFrame)).toBeGreaterThan(9);
			}
			await removeGauge();
		}
	});

	it("reports absent pose instead of displaying stale axes", async () => {
		await openFixture("none");
		await openGaugeCards();
		await addGauge("motion-attitude");
		await seek("00:00:00:15");
		await expectMotionState("noData");
		await waitForPixels("Unexpected axes without pose telemetry", (pixels) =>
			axisPixels(pixels).every((count) => count === 0),
		);
	});
});
