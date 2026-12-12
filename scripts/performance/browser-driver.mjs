#!/usr/bin/env node

import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import {
	appendFile,
	mkdir,
	readFile,
	unlink,
	writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ciChromeProfileArgs } from "../ci-chrome-profile.mjs";
import { hashFile } from "./assets.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const root = resolve(dirname(scriptPath), "../..");
const scriptUrl = new URL("./browser-driver.mjs", import.meta.url);
const DEFAULT_TIMEOUT_MS = 60_000;
const EXPORT_TIMEOUT_MS = 20 * 60_000;
const TICKS_PER_SECOND = 120_000;

function requiredString(value, name) {
	if (typeof value !== "string" || !value.trim())
		throw new Error(`${name} is required`);
	return value;
}

function isOutside({ candidate, parent }) {
	const path = resolve(candidate);
	const base = resolve(parent);
	const segment = relative(base, path);
	return segment !== "" && !segment.startsWith("..") && !isAbsolute(segment)
		? false
		: path !== base;
}

function toFileName(value) {
	return value.replace(/[^a-z0-9._-]/gi, "-");
}

export function abortOnRenderFailure(controller, entry) {
	if (
		entry.level === "error" &&
		/panicked at|WASM compositor trapped|Headless preview render failed|GPUDevice|WebGPU|RuntimeError/.test(
			entry.text ?? "",
		)
	) {
		controller.abort(new Error(`browser render failed: ${entry.text}`));
	}
}

export function parseArgs(values) {
	const args = {};
	for (let index = 0; index < values.length; index += 1) {
		const option = values[index];
		if (!option.startsWith("--"))
			throw new Error(`unknown argument: ${option}`);
		const name = option.slice(2);
		if (!new Set(["plan", "evidence"]).has(name))
			throw new Error(`unknown argument: ${option}`);
		if (args[name])
			throw new Error(`argument supplied more than once: ${option}`);
		const value = values[index + 1];
		if (!value || value.startsWith("--"))
			throw new Error(`missing value for ${option}`);
		args[name] = value;
		index += 1;
	}
	for (const name of ["plan", "evidence"]) {
		if (!args[name]) throw new Error(`--${name} is required`);
	}
	return args;
}

/** Resolve specifically from UI automation; the root dependency graph must stay untouched. */
export function resolveWebdriverIOModule({
	root: repositoryRoot = root,
	resolveModule,
} = {}) {
	const requireFromUiAutomation = createRequire(
		resolve(repositoryRoot, "tests/ui_automation/package.json"),
	);
	const modulePath = (
		resolveModule ||
		requireFromUiAutomation.resolve.bind(requireFromUiAutomation)
	)("webdriverio");
	const expectedParent = resolve(
		repositoryRoot,
		"tests/ui_automation/node_modules",
	);
	if (!resolve(modulePath).startsWith(expectedParent)) {
		throw new Error(
			"WebdriverIO must resolve from tests/ui_automation/node_modules",
		);
	}
	return modulePath;
}

export async function loadWebdriverIO({ root: repositoryRoot = root } = {}) {
	const loaded = await import(
		pathToFileURL(resolveWebdriverIOModule({ root: repositoryRoot })).href
	);
	if (typeof loaded.remote !== "function")
		throw new Error("UI automation WebdriverIO does not expose remote()");
	return loaded;
}

export function buildChromeOptions({
	downloadDirectory,
	browserBinary = process.env.RIMECUT_CHROME_BINARY,
} = {}) {
	requiredString(downloadDirectory, "download directory");
	if (process.env.RIMECUT_PERFORMANCE_HEADLESS === "1")
		throw new Error("headless Chrome is forbidden for performance collection");
	const chromeOptions = {
		args: [
			...ciChromeProfileArgs(),
			"--disable-background-networking",
			"--disable-component-update",
			"--disable-default-apps",
			"--disable-popup-blocking",
			"--no-first-run",
			"--autoplay-policy=no-user-gesture-required",
			"--force-device-scale-factor=1",
		],
		prefs: {
			"download.default_directory": resolve(downloadDirectory),
			"download.prompt_for_download": false,
			"download.directory_upgrade": true,
			"safebrowsing.enabled": true,
		},
	};
	if (browserBinary) chromeOptions.binary = browserBinary;
	const capabilities = {
		browserName: "chrome",
		"goog:chromeOptions": chromeOptions,
	};
	if (!browserBinary)
		capabilities.browserVersion =
			process.env.RIMECUT_PERFORMANCE_BROWSER_VERSION || "152.0.7977.75";
	return {
		browserName: "chrome",
		connectionRetryCount: 0,
		connectionRetryTimeout: 30_000,
		capabilities,
	};
}

export function percentile(values, quantile) {
	if (!Array.isArray(values) || values.length === 0)
		throw new Error("percentile requires a non-empty sample");
	if (!values.every(Number.isFinite))
		throw new Error("percentile requires finite samples");
	if (!Number.isFinite(quantile) || quantile < 0 || quantile > 1)
		throw new Error("percentile quantile must be within [0, 1]");
	const sorted = [...values].sort((left, right) => left - right);
	return sorted[
		Math.min(sorted.length - 1, Math.ceil(sorted.length * quantile) - 1)
	];
}

function parseDurationMs(value) {
	const seconds = Number(value);
	if (!Number.isFinite(seconds) || seconds <= 0)
		throw new Error("export duration is missing or invalid");
	return Math.round(seconds * 1_000);
}

/** Strictly validate independently read ffprobe JSON; no inferred export metadata is accepted. */
export function assertExportProbe({ probe, expected }) {
	if (!probe || !Array.isArray(probe.streams))
		throw new Error("export ffprobe stream data is missing");
	const videos = probe.streams.filter(
		(stream) => stream?.codec_type === "video",
	);
	if (videos.length !== 1)
		throw new Error("export video stream is missing or ambiguous");
	const video = videos[0];
	if (video.width !== expected.width || video.height !== expected.height)
		throw new Error("export dimensions do not match the contract");
	if (video.r_frame_rate !== expected.frameRate)
		throw new Error("export frame rate does not match the contract");
	const outputFrames = Number(video.nb_read_frames);
	if (!Number.isInteger(outputFrames) || outputFrames <= 0)
		throw new Error(
			"export frame count is missing; ffprobe -count_frames is required",
		);
	if (outputFrames !== expected.outputFrames)
		throw new Error("export frame count does not match the contract");
	const audio = probe.streams.filter(
		(stream) => stream?.codec_type === "audio",
	);
	if (audio.length !== 1 || audio[0].codec_name !== "aac")
		throw new Error("export audio stream must be exactly one AAC stream");
	if (video.codec_name !== "h264")
		throw new Error("export video codec must be H.264");
	const durationMs = parseDurationMs(probe.format?.duration);
	if (
		Number.isFinite(expected.durationMs) &&
		Math.abs(durationMs - expected.durationMs) >
			(expected.durationToleranceMs ?? 0)
	)
		throw new Error("export duration does not match the contract");
	return {
		width: video.width,
		height: video.height,
		frameRate: video.r_frame_rate,
		outputFrames,
		durationMs,
		codec: video.codec_name,
		audioStreams: audio.length,
	};
}

async function runProcess({ command, args, timeoutMs, label }) {
	return new Promise((resolvePromise, reject) => {
		const child = spawn(command, args, { shell: false, windowsHide: true });
		let output = "";
		let errors = "";
		child.stdout?.on("data", (chunk) => {
			output += chunk;
		});
		child.stderr?.on("data", (chunk) => {
			errors += chunk;
		});
		const timer = setTimeout(() => {
			child.kill("SIGTERM");
			reject(new Error(`${label} timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		child.once("error", (error) => {
			clearTimeout(timer);
			reject(new Error(`${label} could not start: ${error.message}`));
		});
		child.once("exit", (code, signal) => {
			clearTimeout(timer);
			if (code === 0) resolvePromise({ stdout: output, stderr: errors });
			else
				reject(
					new Error(
						`${label} failed (${signal ? `signal ${signal}` : `exit ${code}`}): ${errors.trim()}`,
					),
				);
		});
	});
}

async function probeExport({ exportPath, probePath, expected }) {
	const ffprobe = process.env.RIMECUT_FFPROBE || "ffprobe";
	const result = await runProcess({
		command: ffprobe,
		args: [
			"-v",
			"error",
			"-count_frames",
			"-show_entries",
			"format=duration:stream=codec_type,codec_name,width,height,r_frame_rate,nb_read_frames",
			"-of",
			"json",
			exportPath,
		],
		timeoutMs: DEFAULT_TIMEOUT_MS,
		label: "ffprobe export",
	});
	let probe;
	try {
		probe = JSON.parse(result.stdout);
	} catch {
		throw new Error("ffprobe export output was not JSON");
	}
	const metrics = assertExportProbe({ probe, expected });
	await writeFile(probePath, `${JSON.stringify(probe, null, 2)}\n`);
	return metrics;
}

async function waitForStatus({ baseUrl, timeoutMs = DEFAULT_TIMEOUT_MS }) {
	const deadline = Date.now() + timeoutMs;
	let lastError = "not started";
	while (Date.now() < deadline) {
		try {
			const response = await fetch(`${baseUrl}/status`);
			if (response.ok) return;
			lastError = `HTTP ${response.status}`;
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
		}
		await delay(200);
	}
	throw new Error(`ChromeDriver did not become ready: ${lastError}`);
}

async function startChromeDriver() {
	const existing = process.env.RIMECUT_WEBDRIVER_URL;
	if (existing) {
		const endpoint = new URL(existing);
		await waitForStatus({ baseUrl: endpoint.origin });
		return {
			connection: {
				hostname: endpoint.hostname,
				port: Number(endpoint.port || 80),
				protocol: endpoint.protocol.replace(":", ""),
				path: endpoint.pathname === "/" ? "/" : endpoint.pathname,
			},
			close: async () => {},
		};
	}
	const command = process.env.RIMECUT_CHROMEDRIVER;
	if (!command) return { connection: {}, close: async () => {} };
	const port = Number(process.env.RIMECUT_CHROMEDRIVER_PORT || 9515);
	if (!Number.isInteger(port) || port < 1 || port > 65535)
		throw new Error("RIMECUT_CHROMEDRIVER_PORT must be a valid port");
	const child = spawn(command, [`--port=${port}`], {
		shell: false,
		windowsHide: true,
		stdio: "ignore",
	});
	try {
		await waitForStatus({ baseUrl: `http://127.0.0.1:${port}` });
	} catch (error) {
		child.kill("SIGTERM");
		throw error;
	}
	return {
		connection: { hostname: "127.0.0.1", port, protocol: "http", path: "/" },
		close: async () => {
			if (!child.killed) child.kill("SIGTERM");
		},
	};
}

async function waitUntil(
	browser,
	predicate,
	{ timeout = DEFAULT_TIMEOUT_MS, message },
) {
	await browser.waitUntil(predicate, {
		timeout,
		interval: 100,
		timeoutMsg: message,
	});
}

// Existence is not readiness. Controls may be mounted while the project store
// initializes, and asset actions become visible only on hover. Check the actual
// browser DOM state rather than WebDriver's platform-specific visibility probe.
async function click(browser, selector, message) {
	await waitUntil(
		browser,
		async () =>
			browser.execute((target) => {
				const element = document.querySelector(target);
				if (!(element instanceof HTMLElement)) return false;
				const style = getComputedStyle(element);
				const bounds = element.getBoundingClientRect();
				const hit = document.elementFromPoint(
					bounds.left + bounds.width / 2,
					bounds.top + bounds.height / 2,
				);
				return (
					style.display !== "none" &&
					style.visibility !== "hidden" &&
					Number.parseFloat(style.opacity) > 0 &&
					bounds.width > 0 &&
					bounds.height > 0 &&
					!(element instanceof HTMLButtonElement && element.disabled) &&
					Boolean(hit && element.contains(hit))
				);
			}, selector),
		{ message: `${message} did not become visible and enabled` },
	);
	const element = await browser.$(selector);
	await element.click();
	return message;
}

async function createProjectThroughUi(browser) {
	await browser.url("/projects");
	await click(
		browser,
		'[data-testid="new-project-button"]',
		"new project control",
	);
	await waitUntil(
		browser,
		async () =>
			/\/editor\/[^/]+/.test(new URL(await browser.getUrl()).pathname),
		{ message: "new project did not open the editor" },
	);
	await click(browser, '[data-testid="assets-tab-media"]', "media tab");
	await (await browser.$('[data-testid="import-media-button"]')).waitForExist({
		timeout: DEFAULT_TIMEOUT_MS,
	});
}

async function importFileThroughUi(browser, assetPath) {
	const input = await browser.$('[data-testid="media-import-input"]');
	await input.waitForExist({ timeout: DEFAULT_TIMEOUT_MS });
	await input.addValue(resolve(assetPath));
	await waitUntil(
		browser,
		async () => (await browser.$$('[data-testid^="media-item-"]')).length > 0,
		{ timeout: 180_000, message: "imported media did not appear" },
	);
	const addedToTimeline = await browser.execute(() => {
		const button = document.querySelector('[data-testid="add-to-timeline"]');
		if (!(button instanceof HTMLButtonElement)) return false;
		button.click();
		return true;
	});
	if (!addedToTimeline) throw new Error("add-to-timeline button not found");
	await (await browser.$('[data-testid="timeline-element"]')).waitForExist({
		timeout: DEFAULT_TIMEOUT_MS,
	});
}

async function configureProjectThroughManagers(
	browser,
	{ exportCase, isPanorama },
) {
	return browser.executeAsync(
		(settings, done) => {
			void (async () => {
				try {
					const editor = window.__rimecutEditor;
					if (!editor) throw new Error("window.__rimecutEditor is unavailable");
					const scene = editor.scenes.getActiveScene();
					const track = Object.values(scene.tracks).find(
						(candidate) =>
							Array.isArray(candidate?.elements) &&
							candidate.elements.some((element) => element?.type === "video"),
					);
					const clip = track?.elements.find(
						(element) => element?.type === "video",
					);
					const asset = editor.media
						.getAssets()
						.find((candidate) => candidate.id === clip?.mediaId);
					const sourceDurationSeconds = Number(asset?.duration);
					if (
						!track?.id ||
						!clip?.id ||
						!Number.isFinite(sourceDurationSeconds) ||
						sourceDurationSeconds <= 0
					)
						throw new Error(
							"timeline video, track ID, or source duration is unavailable",
						);
					const params = { ...(clip.params ?? {}), "gyro.enabled": false };
					if (settings.isPanorama)
						Object.assign(params, {
							"panorama.mode": "erp",
							"panorama.fov": 360,
							"panorama.distortion": 0,
							"panorama.pan": 0,
							"panorama.tilt": 0,
							"panorama.roll": 0,
							"panorama.stitchMode": "direct",
						});
					await editor.timeline.updateElementTrim({
						elementId: clip.id,
						startTime: 0,
						trimStart: 0,
						trimEnd: 0,
						duration: Math.round(
							sourceDurationSeconds * settings.ticksPerSecond,
						),
						ripplePolicy: "leave",
					});
					await editor.timeline.updateElements({
						updates: [
							{ trackId: track.id, elementId: clip.id, patch: { params } },
						],
					});
					await editor.project.updateSettings({
						settings: {
							canvasSize: { width: settings.width, height: settings.height },
							fps: {
								numerator: settings.numerator,
								denominator: settings.denominator,
							},
						},
						pushHistory: false,
					});
					done({
						ok: true,
						trackId: track.id,
						elementId: clip.id,
						sourceDurationSeconds,
					});
				} catch (error) {
					done({
						ok: false,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			})();
		},
		{ ...exportCase, isPanorama, ticksPerSecond: TICKS_PER_SECOND },
	);
}

async function trimForExportThroughManager(
	browser,
	{ elementId, sourceDurationSeconds, durationSeconds },
) {
	if (
		!Number.isFinite(sourceDurationSeconds) ||
		sourceDurationSeconds < durationSeconds
	)
		throw new Error("source is shorter than the required export range");
	const result = await browser.executeAsync(
		(input, done) => {
			void (async () => {
				try {
					const editor = window.__rimecutEditor;
					if (!editor) throw new Error("window.__rimecutEditor is unavailable");
					await editor.timeline.updateElementTrim({
						elementId: input.elementId,
						startTime: 0,
						trimStart: 0,
						trimEnd: 0,
						duration: input.durationSeconds * input.ticksPerSecond,
						ripplePolicy: "leave",
					});
					done({ ok: true });
				} catch (error) {
					done({
						ok: false,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			})();
		},
		{ elementId, durationSeconds, ticksPerSecond: TICKS_PER_SECOND },
	);
	assertManagerResult(result, "deterministic export trim");
}

function assertManagerResult(result, action) {
	if (!result?.ok)
		throw new Error(`${action} failed: ${result?.error || "unknown error"}`);
}

async function observerCall(browser, method, argument) {
	const result = await browser.executeAsync(
		(name, value, done) => {
			void (async () => {
				try {
					const observer = window.__rimecutPerformance;
					if (!observer || typeof observer[name] !== "function")
						throw new Error(
							`window.__rimecutPerformance.${name} is unavailable`,
						);
					done({ ok: true, value: await observer[name](value) });
				} catch (error) {
					done({
						ok: false,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			})();
		},
		method,
		argument,
	);
	assertManagerResult(result, `performance observer ${method}`);
	return result.value;
}

export function normalizeObserverSnapshot(snapshot) {
	if (
		!["raf", "preview", "decoder", "compositor"].every((metric) =>
			snapshot?.supportedMetrics?.includes(metric),
		)
	)
		throw new Error(
			"performance observer is missing real metric instrumentation",
		);
	const raw = snapshot?.rawEvents;
	const counterFields = [
		"rafCallbacks",
		"previewFrames",
		"decoderFrames",
		"compositorFrames",
	];
	if (
		!raw ||
		!counterFields.every(
			(field) => Number.isInteger(raw[field]) && raw[field] >= 0,
		)
	)
		throw new Error(
			"performance observer did not provide all raw integer counters",
		);
	const intervals = snapshot?.trace?.rafIntervalsMs;
	if (
		!Array.isArray(intervals) ||
		intervals.length === 0 ||
		!intervals.every((value) => Number.isFinite(value) && value >= 0)
	)
		throw new Error("performance observer did not provide raw rAF intervals");
	if (!Array.isArray(snapshot?.buckets))
		throw new Error("performance observer did not provide raw buckets");
	return {
		rawEvents: {
			...Object.fromEntries(counterFields.map((field) => [field, raw[field]])),
			intervalSamples: intervals.length,
		},
		trace: { rafIntervalsMs: intervals },
		buckets: snapshot.buckets,
		window: snapshot.window,
		workers: snapshot.workers,
	};
}

async function setSourceStartThroughManager(browser, seconds) {
	const result = await browser.executeAsync(
		(sourceSeconds, ticksPerSecond, done) => {
			void (async () => {
				try {
					const editor = window.__rimecutEditor;
					if (!editor) throw new Error("window.__rimecutEditor is unavailable");
					if (editor.playback.getIsPlaying())
						throw new Error("preview seek requires paused playback");
					editor.playback.seek({ time: sourceSeconds * ticksPerSecond });
					const scene = editor.scenes.getActiveScene();
					const clip = scene.tracks.main.elements.find(
						(element) => element.type === "video",
					);
					const session = editor.getHeadlessSession();
					if (!clip || typeof session?.warmUp !== "function")
						throw new Error("real Worker prewarm boundary is unavailable");
					const warmed = await session.warmUp({
						mediaId: clip.mediaId,
						instanceKey: clip.id,
						time: sourceSeconds,
					});
					if (!warmed) throw new Error("source start frame did not warm up");
					done({ ok: true });
				} catch (error) {
					done({
						ok: false,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			})();
		},
		seconds,
		TICKS_PER_SECOND,
	);
	assertManagerResult(result, "deterministic preview seek");
}

async function assertVisibleForeground(browser) {
	const visible = await browser.execute(
		() => document.visibilityState === "visible" && document.hasFocus(),
	);
	if (!visible)
		throw new Error(
			"performance preview requires a visible, foreground Chrome tab",
		);
}

async function runPreviewRound(
	browser,
	{ media, preview, decoderCountingRule, signal },
) {
	signal.throwIfAborted();
	await setSourceStartThroughManager(browser, preview.sourceStartSeconds);
	await assertVisibleForeground(browser);
	await click(
		browser,
		'[data-testid="preview-play-pause"]',
		"preview play control",
	);
	await waitUntil(
		browser,
		() =>
			browser.execute(
				() => window.__rimecutEditor?.playback.getIsPlaying() === true,
			),
		{ message: "playback did not start" },
	);
	await delay(preview.warmupMs, undefined, { signal });
	await assertVisibleForeground(browser);
	await observerCall(browser, "begin", {
		reset: true,
		durationMs: preview.measureMs,
	});
	const playbackStartSeconds = await browser.execute(
		() =>
			Number(window.__rimecutEditor?.playback?.getCurrentTime?.() ?? NaN) /
			120_000,
	);
	await delay(preview.measureMs, undefined, { signal });
	await observerCall(browser, "stop");
	const snapshot = normalizeObserverSnapshot(
		await observerCall(browser, "snapshot"),
	);
	const elapsedMs = snapshot.window?.durationMs;
	if (
		!Number.isFinite(elapsedMs) ||
		Math.abs(elapsedMs - preview.measureMs) > 250
	)
		throw new Error("observer did not close the fixed measurement window");
	const playbackEndSeconds = await browser.execute(
		() =>
			Number(window.__rimecutEditor?.playback?.getCurrentTime?.() ?? NaN) /
			120_000,
	);
	await click(
		browser,
		'[data-testid="preview-play-pause"]',
		"preview pause control",
	);
	await waitUntil(
		browser,
		() =>
			browser.execute(
				() => window.__rimecutEditor?.playback.getIsPlaying() === false,
			),
		{ message: "playback did not pause" },
	);
	await assertVisibleForeground(browser);
	const playbackAdvanceSeconds = playbackEndSeconds - playbackStartSeconds;
	if (!Number.isFinite(playbackAdvanceSeconds) || playbackAdvanceSeconds < 0)
		throw new Error(
			"playback manager did not provide a valid measured playback advance",
		);
	return {
		media,
		decoderCountingRule,
		metrics: {
			warmupMs: preview.warmupMs,
			elapsedMs,
			p95IntervalMs: percentile(snapshot.trace.rafIntervalsMs, 0.95),
			sourceStartSeconds: preview.sourceStartSeconds,
			playbackRate: preview.playbackRate,
			playbackAdvanceSeconds,
		},
		rawEvents: snapshot.rawEvents,
		trace: snapshot.trace,
		buckets: snapshot.buckets,
		workers: snapshot.workers,
	};
}

async function exportThroughManager(
	browser,
	{ exportCase, destinationDirectory, caseId },
) {
	const result = await browser.executeAsync(
		(options, done) => {
			void (async () => {
				try {
					const editor = window.__rimecutEditor;
					if (!editor) throw new Error("window.__rimecutEditor is unavailable");
					const started = performance.now();
					const outcome = await editor.project.export({ options });
					if (outcome?.success && outcome.output) {
						window.__rimecutPerformanceExportOutput = outcome.output;
					}
					const elapsedMs = performance.now() - started;
					done({
						ok: true,
						elapsedMs,
						outcome: {
							success: outcome?.success,
							error: outcome?.error,
							cancelled: outcome?.cancelled,
							filename: outcome?.output?.filename,
							byteLength: outcome?.output?.byteLength?.(),
						},
					});
				} catch (error) {
					done({
						ok: false,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			})();
		},
		{
			format: "mp4",
			quality: "high",
			fps: exportCase.fps,
			includeAudio: true,
			resolutionHeight: exportCase.height,
		},
	);
	const exportElapsedMs = result.elapsedMs;
	assertManagerResult(result, "project export");
	if (
		!result.outcome?.success ||
		result.outcome.cancelled ||
		!Number.isSafeInteger(result.outcome.byteLength) ||
		result.outcome.byteLength <= 0
	)
		throw new Error(
			`project export failed: ${result.outcome?.error || "missing streamed output"}`,
		);
	const outputPath = resolve(
		destinationDirectory,
		`${toFileName(caseId)}-${toFileName(result.outcome.filename || "export.mp4")}`,
	);
	await writeFile(outputPath, Buffer.alloc(0));
	let copied = false;
	try {
		for (
			let offset = 0;
			offset < result.outcome.byteLength;
			offset += 1_048_576
		) {
			const length = Math.min(1_048_576, result.outcome.byteLength - offset);
			const chunk = await browser.executeAsync(
				(start, size, done) => {
					void (async () => {
						try {
							const blob =
								await window.__rimecutPerformanceExportOutput?.toBlob();
							if (!blob)
								throw new Error("streamed export output is unavailable");
							const reader = new FileReader();
							reader.onload = () =>
								done({
									ok: true,
									base64: String(reader.result).split(",", 2)[1],
								});
							reader.onerror = () =>
								done({
									ok: false,
									error: "could not read streamed export chunk",
								});
							reader.readAsDataURL(blob.slice(start, start + size));
						} catch (error) {
							done({
								ok: false,
								error: error instanceof Error ? error.message : String(error),
							});
						}
					})();
				},
				offset,
				length,
			);
			assertManagerResult(chunk, "streamed export chunk");
			if (typeof chunk.base64 !== "string")
				throw new Error("streamed export chunk was not base64");
			await appendFile(outputPath, Buffer.from(chunk.base64, "base64"));
		}
		copied = true;
	} finally {
		try {
			await browser.executeAsync((done) => {
				void (async () => {
					try {
						await window.__rimecutPerformanceExportOutput?.close();
						delete window.__rimecutPerformanceExportOutput;
						done({ ok: true });
					} catch (error) {
						done({
							ok: false,
							error: error instanceof Error ? error.message : String(error),
						});
					}
				})();
			});
		} finally {
			if (!copied) await unlink(outputPath).catch(() => {});
		}
	}
	return { path: outputPath, elapsedMs: exportElapsedMs };
}

function frameRateParts(value) {
	const [numerator, denominator] = requiredString(value, "export frame rate")
		.split("/")
		.map(Number);
	if (
		!Number.isInteger(numerator) ||
		!Number.isInteger(denominator) ||
		numerator <= 0 ||
		denominator <= 0
	)
		throw new Error("export frame rate must be a positive fraction");
	return { numerator, denominator };
}

async function runCase({ browser, plan, name, downloadsDirectory, signal }) {
	const asset = plan.assets?.[name];
	const contract = plan.evidenceContracts?.[name];
	if (!asset || !contract)
		throw new Error(`plan is missing ${name} asset or evidence contract`);
	const configPreview = plan.config?.cases?.preview;
	const config = plan.config?.cases;
	if (!configPreview || !config?.export)
		throw new Error("plan is missing preview or export configuration");
	if (config.previewRounds !== 2)
		throw new Error("performance driver requires exactly two preview rounds");
	const decoderCountingRule = contract.preview?.decoderCountingRule;
	if (typeof decoderCountingRule !== "string" || !decoderCountingRule)
		throw new Error(
			"evidence contract preview decoderCountingRule is required",
		);
	const exportCase = config.export[name];
	const rate = frameRateParts(exportCase.frameRate);
	const expected = {
		width: exportCase.width,
		height: exportCase.height,
		frameRate: exportCase.frameRate,
		outputFrames: contract.export.expectedOutputFrames,
		durationMs: contract.export.durationMs,
		durationToleranceMs: contract.export.durationToleranceMs,
		numerator: rate.numerator,
		denominator: rate.denominator,
		fps: rate,
	};
	await createProjectThroughUi(browser);
	signal.throwIfAborted();
	await setBenchmarkViewport(browser, browser.options);
	await importFileThroughUi(browser, asset.path);
	signal.throwIfAborted();
	const setup = await configureProjectThroughManagers(browser, {
		exportCase: expected,
		isPanorama: name === "panorama",
	});
	assertManagerResult(setup, "full-source deterministic project setup");
	signal.throwIfAborted();
	const preview = {
		warmupMs: config.warmupMs,
		measureMs: config.measureMs,
		sourceStartSeconds: configPreview.sourceStartSeconds,
		playbackRate: configPreview.playbackRate,
	};
	const rounds = [];
	for (let index = 0; index < config.previewRounds; index += 1)
		rounds.push(
			await runPreviewRound(browser, {
				media: contract.previewMedia,
				preview,
				decoderCountingRule,
				signal,
			}),
		);
	await writeFile(
		resolve(plan.outputDirectory, `${name}-preview.json`),
		`${JSON.stringify({ status: "preview-only", commit: plan.source?.commit, asset: contract.asset, environment: { ...plan.identity, ...(await collectRuntimeEnvironment(browser)) }, preview: { rounds } }, null, 2)}\n`,
	);
	const exportDurationSeconds =
		config.export.sourceRangeSeconds.end -
		config.export.sourceRangeSeconds.start;
	signal.throwIfAborted();
	await trimForExportThroughManager(browser, {
		...setup,
		durationSeconds: exportDurationSeconds,
	});
	signal.throwIfAborted();
	const outputDirectory = downloadsDirectory;
	const exported = await exportThroughManager(browser, {
		exportCase: expected,
		destinationDirectory: outputDirectory,
		caseId: name,
	});
	signal.throwIfAborted();
	const probePath = resolve(
		outputDirectory,
		`${toFileName(name)}-ffprobe.json`,
	);
	const metrics = await probeExport({
		exportPath: exported.path,
		probePath,
		expected,
	});
	const caseEnvironment = {
		...plan.identity,
		...(await collectRuntimeEnvironment(browser)),
	};
	return {
		identity: {
			environment: caseEnvironment,
			config: { id: contract.id, digest: contract.digest },
			asset: contract.asset,
			...(plan.source?.commit ? { commit: plan.source.commit } : {}),
		},
		preview: { rounds },
		export: {
			media: contract.exportMedia,
			outputPath: exported.path,
			sha256: await hashFile(exported.path),
			probePath,
			metrics: { elapsedMs: exported.elapsedMs, ...metrics },
			rawEvents: { encodedFrames: metrics.outputFrames },
		},
	};
}

function isPermittedOutputDirectory({ outputDirectory, environment }) {
	if (isOutside({ candidate: outputDirectory, parent: root })) return true;
	const artifactDirectory = resolve(root, "performance-results");
	const contained = relative(artifactDirectory, resolve(outputDirectory));
	return (
		Boolean(environment.CI_JOB_ID) &&
		contained !== "" &&
		!contained.startsWith("..") &&
		!isAbsolute(contained)
	);
}

async function setWindowRect(browser, rectangle) {
	if (typeof browser.setWindowRect === "function")
		return browser.setWindowRect(null, null, rectangle.width, rectangle.height);
	if (typeof browser.setWindowSize === "function")
		return browser.setWindowSize(rectangle.width, rectangle.height);
	throw new Error("WebDriver session does not support setWindowRect");
}

async function setBenchmarkViewport(browser, connection) {
	const target = { width: 1920, height: 1080 };
	await setWindowRect(browser, target);
	const hostname = connection.hostname ?? "127.0.0.1";
	const port = connection.port ?? browser.options.port;
	const protocol = connection.protocol ?? "http";
	const basePath = connection.path ?? "/";
	const endpoint = `${protocol}://${hostname}:${port}${basePath.replace(/\/$/, "")}/session/${browser.sessionId}/goog/cdp/execute`;
	const response = await fetch(endpoint, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			cmd: "Emulation.setDeviceMetricsOverride",
			params: {
				width: target.width,
				height: target.height,
				deviceScaleFactor: 1,
				mobile: false,
			},
		}),
		signal: AbortSignal.timeout(10_000),
	});
	if (!response.ok)
		throw new Error(
			`could not set benchmark viewport: ChromeDriver CDP HTTP ${response.status}`,
		);
	await browser.waitUntil(
		async () => {
			const viewport = await browser.execute(() => ({
				width: window.innerWidth,
				height: window.innerHeight,
				dpr: window.devicePixelRatio,
			}));
			return (
				viewport.width === target.width &&
				viewport.height === target.height &&
				viewport.dpr === 1
			);
		},
		{
			timeout: 10_000,
			interval: 100,
			timeoutMsg: "benchmark content viewport must be 1920x1080 at DPR 1",
		},
	);
}

async function collectRuntimeEnvironment(browser) {
	const stable = await browser.execute(() => {
		const canvas = document.createElement("canvas");
		const gl = canvas.getContext("webgl2") || canvas.getContext("webgl");
		const debug = gl?.getExtension("WEBGL_debug_renderer_info");
		const gpu = gl
			? String(
					debug
						? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)
						: gl.getParameter(gl.RENDERER),
				)
			: "unavailable";
		const editor = window.__rimecutEditor;
		return {
			gpu,
			canvas: `${window.innerWidth}x${window.innerHeight}@${window.devicePixelRatio}`,
			provider: String(editor?.renderer?.constructor?.name || "unavailable"),
			version: String(
				document
					.querySelector('meta[name="rimecut-version"]')
					?.getAttribute("content") || "unavailable",
			),
		};
	});
	const capabilities = browser.capabilities || {};
	return {
		browser: String(capabilities.browserName || "chrome"),
		browserVersion: String(
			capabilities.browserVersion || capabilities.version || "unavailable",
		),
		...stable,
	};
}

export async function runDriver({ plan, environment = process.env } = {}) {
	if (!plan || typeof plan !== "object")
		throw new Error("performance plan is required");
	const outputDirectory = requiredString(
		plan.outputDirectory,
		"plan outputDirectory",
	);
	if (!isPermittedOutputDirectory({ outputDirectory, environment }))
		throw new Error(
			"performance export/probe output directory must be outside the repository or a CI performance artifact directory",
		);
	const baseUrl = requiredString(
		environment.RIMECUT_PERFORMANCE_BASE_URL,
		"RIMECUT_PERFORMANCE_BASE_URL",
	);
	const downloadsDirectory = resolve(outputDirectory, "browser-downloads");
	await mkdir(downloadsDirectory, { recursive: true });
	console.log("performance: loading WebDriver and preparing headed Chrome");
	const webdriver = await loadWebdriverIO();
	const chromeDriver = await startChromeDriver();
	const browserErrors = [];
	let caseErrors = [];
	let currentCase = null;
	let browser;
	try {
		browser = await webdriver.remote({
			...buildChromeOptions({ downloadDirectory: downloadsDirectory }),
			...chromeDriver.connection,
			baseUrl,
			logLevel: "warn",
		});
		browser.on("log.entryAdded", (entry) => {
			if (entry.level !== "error") return;
			if (currentCase) abortOnRenderFailure(currentCase, entry);
			browserErrors.push({
				text: entry.text,
				timestamp: entry.timestamp,
				source: entry.source,
				stackTrace: entry.stackTrace,
			});
			if (currentCase && caseErrors.length < 100) {
				caseErrors.push(browserErrors.at(-1));
			}
			if (browserErrors.length > 100) browserErrors.shift();
		});
		console.log("performance: headed Chrome session ready");
		await browser.setTimeout({ script: EXPORT_TIMEOUT_MS });
		await browser.url(baseUrl);
		await browser.execute(() => {
			localStorage.setItem("hasSeenOnboarding", "true");
			localStorage.setItem("rimecut-storage-persist-dismissed", "true");
		});
		await setBenchmarkViewport(browser, {
			...browser.options,
			...chromeDriver.connection,
		});
		const runtimeIdentity = {
			...plan.identity,
			...(await collectRuntimeEnvironment(browser)),
		};
		const evidence = {};
		for (const name of ["normal", "panorama"]) {
			currentCase = new AbortController();
			caseErrors = [];
			try {
				console.log(`performance: starting ${name} import/preview/export`);
				evidence[name] = await runCase({
					browser,
					plan: { ...plan, identity: runtimeIdentity },
					name,
					downloadsDirectory,
					signal: currentCase.signal,
				});
				console.log(`performance: ${name} complete`);
			} catch (error) {
				const failure = currentCase.signal.aborted
					? currentCase.signal.reason
					: error;
				evidence[name] = {
					status: "invalid",
					error: failure.message,
					commit: plan.source?.commit,
					browserErrors: [...caseErrors],
				};
				// Abort the current workload before another preview round/export.
				await browser
					.execute(async () => {
						try {
							await window.__rimecutPerformance?.stop();
						} finally {
							window.__rimecutEditor?.playback.pause();
						}
					})
					.catch(() => {});
				await browser
					.saveScreenshot(resolve(outputDirectory, `${name}-failure.png`))
					.catch(() => {});
				await writeFile(
					resolve(outputDirectory, `${name}-failure.json`),
					JSON.stringify(evidence[name], null, 2),
				);
			} finally {
				currentCase = null;
			}
		}
		return evidence;
	} catch (error) {
		if (browser) {
			await browser
				.saveScreenshot(resolve(outputDirectory, "failure.png"))
				.catch(() => {});
			const diagnostic = await browser
				.execute(() => ({
					url: location.href,
					body: document.body.innerText.slice(0, 10000),
					viewport: {
						innerWidth,
						innerHeight,
						outerWidth,
						outerHeight,
						dpr: devicePixelRatio,
					},
					controls: [...document.querySelectorAll("[data-testid]")]
						.slice(0, 50)
						.map((node) => ({
							id: node.getAttribute("data-testid"),
							rect: JSON.stringify(node.getBoundingClientRect().toJSON()),
							style: getComputedStyle(node).pointerEvents,
						})),
				}))
				.catch(() => null);
			await writeFile(
				resolve(outputDirectory, "failure.json"),
				JSON.stringify(
					{ message: error.message, diagnostic, browserErrors },
					null,
					2,
				),
			);
		}
		throw error;
	} finally {
		try {
			await browser?.deleteSession();
		} finally {
			await chromeDriver.close();
		}
	}
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const planPath = resolve(args.plan);
	const evidencePath = resolve(args.evidence);
	const plan = JSON.parse(await readFile(planPath, "utf8"));
	const evidence = await runDriver({ plan });
	await mkdir(dirname(evidencePath), { recursive: true });
	await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
	const failures = Object.entries(evidence).filter(
		([, value]) => value.status === "invalid",
	);
	if (failures.length)
		throw new Error(
			failures.map(([name, value]) => `${name}: ${value.error}`).join("; "),
		);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(scriptUrl)) {
	main().catch((error) => {
		console.error(
			`performance browser driver: ${error instanceof Error ? error.message : error}`,
		);
		process.exitCode = 1;
	});
}
