import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
	addClipToTimeline,
	clearAppState,
	importMedia,
	MEDIA_IMPORT_BUTTON_SELECTOR,
	openNewProject,
	waitForMediaItem,
} from "./editor";

/**
 * Actual-frame capture harness for real dual-fisheye panorama media.
 *
 * The suite is self-contained: it installs a deterministic UI locale, imports
 * the fixture through the native-path E2E transport, applies the requested
 * stitch-mode sequence (default Direct -> Adaptive -> Direct), captures the
 * real preview canvas at uniform sample times, and writes both visible PNGs
 * and machine-readable pixel/solver evidence.
 *
 * It never reads source text to decide whether stitching ran: Adaptive
 * evidence comes from the runtime's own solver transport events
 * (`__adaptivePerf`), the adaptive trace (`__RIMECUT_ADAPTIVE_RUNTIME_TRACE__`)
 * and material pixel differences between Direct and Adaptive frames.
 */

export type StitchModeName = "direct" | "nn-features" | "opflow";

const STITCH_LABELS: Record<StitchModeName, string> = {
	direct: "Direct",
	"nn-features": "Adaptive Stitching - Feature Points",
	opflow: "Adaptive Stitching - Optical Flow",
};

const ALLOWED_MODES: readonly StitchModeName[] = [
	"direct",
	"nn-features",
	"opflow",
];

const DEFAULT_MODES = "direct,nn-features,direct";
const GRID_COLS = 32;
const GRID_ROWS = 16;
const MAX_UNIQUE_COLORS = 8192;
const PREVIEW_PLAY_PAUSE = '[data-testid="preview-play-pause"]';
const TIME_DISPLAY = '[title="Click to edit time"]';
const TIME_INPUT = 'input[placeholder*=":"]';

export interface FrameGrid {
	readonly cols: number;
	readonly rows: number;
	readonly luminance: readonly number[];
}

export interface FrameStats {
	readonly width: number;
	readonly height: number;
	readonly mean: readonly [number, number, number];
	readonly luminanceStdDev: number;
	readonly uniqueColors: number;
	readonly centerPixel: readonly number[];
	readonly alphaMin: number;
	readonly grid: FrameGrid;
}

export interface CapturedFrame {
	readonly label: string;
	readonly mode: StitchModeName;
	readonly index: number;
	readonly seconds: number;
	readonly timecode: string;
	readonly uiStitchMode: string;
	readonly projectionLabel: string;
	readonly png: string;
	readonly screenshot: string;
	readonly stats: FrameStats;
}

interface CaptureSuiteOptions {
	readonly suiteTitle: string;
	/** Defaults overridden by `SEAM_MODES`. */
	readonly defaultModes?: string;
	readonly defaultLabel?: string;
}

interface CapturePlan {
	readonly fixturePath: string;
	readonly fixtureName: string;
	readonly fixtureRoot: string;
	readonly duration: number;
	readonly fps: number;
	readonly label: string;
	readonly outputDir: string;
	readonly modes: readonly StitchModeName[];
	readonly times: readonly number[];
	readonly indices: readonly number[];
	readonly locale: string;
	readonly requireAdaptiveEvidence: boolean;
}

function parseModes(
	raw: string | undefined,
	fallback: string,
): StitchModeName[] {
	const source = raw?.trim() ? raw : fallback;
	const modes = source
		.split(",")
		.map((mode) => mode.trim())
		.filter((mode) => mode.length > 0);
	if (modes.length === 0)
		throw new Error("SEAM_MODES resolved to an empty list");
	const invalid = modes.filter(
		(mode) => !ALLOWED_MODES.includes(mode as StitchModeName),
	);
	if (invalid.length > 0) {
		throw new Error(
			`SEAM_MODES contains unsupported modes: ${invalid.join(", ")} (allowed: ${ALLOWED_MODES.join(", ")})`,
		);
	}
	return modes as StitchModeName[];
}

function resolveFixturePath(
	fixture: string,
	fixtureRootEnv: string | undefined,
) {
	const candidate = resolve(fixture);
	if (existsSync(candidate)) {
		return {
			path: candidate,
			name: basename(candidate),
			root: dirname(candidate),
		};
	}
	if (fixtureRootEnv) {
		const rooted = resolve(join(fixtureRootEnv, fixture));
		if (existsSync(rooted)) {
			return { path: rooted, name: fixture, root: resolve(fixtureRootEnv) };
		}
	}
	throw new Error(
		`real-media fixture was not found: ${fixture}${fixtureRootEnv ? ` (also tried ${join(fixtureRootEnv, fixture)})` : " and RIMECUT_E2E_FIXTURES is unset"}`,
	);
}

export function resolveCapturePlan(
	options: CaptureSuiteOptions,
	env: NodeJS.ProcessEnv = process.env,
): CapturePlan | null {
	const fixture = env.SEAM_FIXTURE?.trim();
	if (!fixture) return null;

	const duration = Number(env.SEAM_DURATION_SECONDS);
	if (!Number.isFinite(duration) || duration <= 0) {
		throw new Error(
			"SEAM_DURATION_SECONDS must be a positive number when SEAM_FIXTURE is set",
		);
	}
	const fps = Number(env.SEAM_FPS || "30");
	if (!Number.isFinite(fps) || fps <= 0) {
		throw new Error(
			`SEAM_FPS must be a positive number; received ${env.SEAM_FPS}`,
		);
	}

	const resolved = resolveFixturePath(fixture, env.SEAM_FIXTURE_ROOT);
	// Keep the shared import helper's preflight contract satisfied; the app
	// resolves the real path through its own RIMECUT_E2E_FIXTURES.
	if (!env.RIMECUT_E2E_FIXTURES) {
		process.env.RIMECUT_E2E_FIXTURES = resolved.root;
	}

	const frameCount = Number(env.SEAM_FRAME_COUNT || "10");
	if (!Number.isInteger(frameCount) || frameCount < 1) {
		throw new Error(
			`SEAM_FRAME_COUNT must be a positive integer; received ${env.SEAM_FRAME_COUNT}`,
		);
	}
	const times = Array.from(
		{ length: frameCount },
		(_, index) => (duration * (index + 1)) / (frameCount + 1),
	);
	const indices = env.SEAM_INDICES?.trim()
		? env.SEAM_INDICES.split(",")
				.map((value) => Number(value.trim()))
				.filter((value) => Number.isInteger(value))
				.filter((value) => value >= 0 && value < times.length)
		: times.map((_, index) => index);
	if (indices.length === 0) {
		throw new Error("SEAM_INDICES did not select any sample index");
	}

	const label =
		env.SEAM_LABEL?.trim() || options.defaultLabel || "actual-media";
	const outputDir = resolve(env.SEAM_OUTPUT_DIR || "./seam-captures");
	mkdirSync(outputDir, { recursive: true });

	return {
		fixturePath: resolved.path,
		fixtureName: resolved.name,
		fixtureRoot: resolved.root,
		duration,
		fps,
		label,
		outputDir,
		modes: parseModes(env.SEAM_MODES, options.defaultModes ?? DEFAULT_MODES),
		times,
		indices,
		locale: env.SEAM_LOCALE?.trim() || "en",
		requireAdaptiveEvidence: env.SEAM_REQUIRE_ADAPTIVE_EVIDENCE !== "0",
	};
}

function timecodeFor(seconds: number, fps: number): string {
	const whole = Math.floor(seconds);
	const frames = Math.round((seconds - whole) * fps);
	const hh = Math.floor(whole / 3600);
	const mm = Math.floor(whole / 60) % 60;
	const ss = whole % 60;
	return [hh, mm, ss, frames]
		.map((value) => String(value).padStart(2, "0"))
		.join(":");
}

function parseTimecodeSeconds(text: string, fps: number): number | null {
	const match = text.trim().match(/^(\d{2}):(\d{2}):(\d{2}):(\d{2})$/);
	if (!match) return null;
	const [, hours, minutes, seconds, frames] = match;
	return (
		Number(hours) * 3600 +
		Number(minutes) * 60 +
		Number(seconds) +
		Number(frames) / fps
	);
}

function meanAbsGridDifference(left: FrameGrid, right: FrameGrid): number {
	if (left.luminance.length !== right.luminance.length) {
		throw new Error("frame grids have different sizes");
	}
	let total = 0;
	for (let i = 0; i < left.luminance.length; i += 1) {
		total += Math.abs(left.luminance[i] - right.luminance[i]);
	}
	return total / left.luminance.length;
}

async function readVisibleTimecode(): Promise<string> {
	const text = await browser.execute(() => {
		const panel =
			Array.from(document.querySelectorAll<HTMLElement>(".panel")).find(
				(node) => node.querySelector('[data-testid="preview-play-pause"]'),
			) ?? document.body;
		const display = panel.querySelector<HTMLElement>(
			'[title="Click to edit time"]',
		);
		return display?.textContent?.trim() ?? "";
	});
	if (!text) throw new Error("preview timecode is unavailable");
	return text;
}

async function waitForTimecodeNear(
	targetSeconds: number,
	fps: number,
	toleranceSeconds: number,
): Promise<{ text: string; seconds: number }> {
	const observed: Array<{ text: string; seconds: number }> = [];
	await browser.waitUntil(
		async () => {
			const text = await readVisibleTimecode();
			const seconds = parseTimecodeSeconds(text, fps);
			if (seconds === null) return false;
			observed.push({ text, seconds });
			return Math.abs(seconds - targetSeconds) <= toleranceSeconds;
		},
		{
			timeout: 30_000,
			interval: 100,
			timeoutMsg: `preview did not settle at ${targetSeconds.toFixed(3)}s; last visible timecode was ${observed.at(-1)?.text ?? "unreadable"}`,
		},
	);
	const settled = observed.at(-1);
	if (!settled) throw new Error("preview timecode never became readable");
	return settled;
}

async function seekTo(
	seconds: number,
	fps: number,
): Promise<{ text: string; seconds: number }> {
	const target = timecodeFor(seconds, fps);
	const display = await $(TIME_DISPLAY);
	await display.waitForClickable({ timeout: 15_000 });
	await display.click();
	const input = await $(TIME_INPUT);
	await input.waitForDisplayed({ timeout: 15_000 });
	await input.setValue(target);
	await browser.keys("Enter");
	await $(TIME_DISPLAY).waitForExist({ timeout: 15_000 });
	// The project timecode rounds to the nearest frame; a wider tolerance keeps
	// the check honest across project frame rates while still proving the seek.
	return waitForTimecodeNear(seconds, fps, Math.max(0.15, 2 / fps));
}

async function applyLocale(locale: string): Promise<void> {
	// Same sequence as windows-history: land on /projects, persist the locale
	// into the zustand snapshot + cookie, then hard-reload once so the i18n
	// store rehydrates before any label-based interaction.
	await browser.url("/projects");
	await browser.execute((next: string) => {
		localStorage.setItem(
			"rimecut-locale",
			JSON.stringify({ state: { locale: next }, version: 0 }),
		);
		document.cookie = `rimecut-locale=${next}; path=/; max-age=31536000; SameSite=Lax`;
	}, locale);
	await browser.refresh();
	await browser.waitUntil(
		async () => {
			try {
				return await browser.execute(
					() =>
						document.readyState === "complete" &&
						document.querySelector('[data-testid="new-project-button"]') !==
							null,
				);
			} catch {
				// The execution context is torn down mid-navigation.
				return false;
			}
		},
		{
			timeout: 120_000,
			interval: 250,
			timeoutMsg:
				"app did not boot the projects route after the locale was applied",
		},
	);
}

async function verifyFixtureResolution(
	fixtureName: string,
	expectedPath: string,
): Promise<string> {
	const result = await browser.executeAsync(
		(
			fixture: string,
			done: (value: { path?: string; error?: string }) => void,
		) => {
			// Tauri injects its IPC bridge as an untyped global on the page.
			const internals: unknown = (
				window as Window & { __TAURI_INTERNALS__?: unknown }
			).__TAURI_INTERNALS__;
			if (
				!internals ||
				typeof internals !== "object" ||
				!("invoke" in internals) ||
				typeof internals.invoke !== "function"
			) {
				done({ error: "Tauri IPC is unavailable in this runtime" });
				return;
			}
			// `invoke` is a method on the injected bridge object, so it must keep
			// the bridge as its receiver.
			const invoke = internals.invoke.bind(internals) as (
				command: string,
				args: Record<string, unknown>,
			) => Promise<unknown>;
			invoke("e2e_resolve_fixture", { fixtureName: fixture }).then(
				(path) => done({ path: String(path) }),
				(error) => done({ error: String(error) }),
			);
		},
		fixtureName,
	);
	if (!result?.path) {
		throw new Error(
			`the running app cannot resolve fixture "${fixtureName}": ${result?.error ?? "unknown error"}. ` +
				`Launch the app with RIMECUT_E2E_WEBDRIVER=1 and RIMECUT_E2E_FIXTURES="${dirname(expectedPath)}" ` +
				"(see tests/ui_automation/run-actual-media-ab.ps1 -Launch).",
		);
	}
	// Rust's `canonicalize` prefixes Windows paths with `\\?\`; strip it and
	// the separator style before comparing against the requested fixture.
	const comparablePath = (value: string) =>
		value
			.replace(/\\/g, "/")
			.replace(/^\/\/\?\/+/, "")
			.toLowerCase();
	if (comparablePath(result.path) !== comparablePath(expectedPath)) {
		throw new Error(
			`the running app resolved fixture "${fixtureName}" to ${result.path}, ` +
				`but this run expects ${expectedPath}. Point the app's RIMECUT_E2E_FIXTURES at the fixture directory.`,
		);
	}
	return result.path;
}

async function selectStitchMode(mode: StitchModeName): Promise<void> {
	const trigger = await $("[data-stitch-mode]");
	await trigger.waitForClickable({ timeout: 30_000 });
	const current = await trigger.getAttribute("data-stitch-mode");
	if (current === mode) return;
	await trigger.click();
	const option = await $(
		`//*[@role="option" and normalize-space(.)="${STITCH_LABELS[mode]}"]`,
	);
	await option.waitForExist({ timeout: 30_000 });
	await option.click();
	await browser.waitUntil(
		async () =>
			(await $("[data-stitch-mode]").getAttribute("data-stitch-mode")) === mode,
		{
			timeout: 15_000,
			interval: 100,
			timeoutMsg: `stitch mode did not become "${mode}" (UI locale or Adaptive availability changed)`,
		},
	);
}

async function enableRuntimeEvidence(): Promise<void> {
	await browser.execute(() => {
		const scope = globalThis as Record<string, unknown>;
		scope.__renderPerf = true;
		scope.__RIMECUT_ADAPTIVE_TRACE_ENABLED__ = true;
		scope.__adaptivePerf = [];
		scope.__RIMECUT_ADAPTIVE_RUNTIME_TRACE__ = [];
	});
}

interface RuntimeEvidence {
	readonly perf: Array<Record<string, unknown>>;
	readonly trace: Array<Record<string, unknown>>;
}

async function readRuntimeEvidence(): Promise<RuntimeEvidence> {
	return browser.execute(() => {
		const scope = globalThis as Record<string, unknown>;
		return {
			perf: Array.isArray(scope.__adaptivePerf)
				? (scope.__adaptivePerf as Array<Record<string, unknown>>)
				: [],
			trace: Array.isArray(scope.__RIMECUT_ADAPTIVE_RUNTIME_TRACE__)
				? (scope.__RIMECUT_ADAPTIVE_RUNTIME_TRACE__ as Array<
						Record<string, unknown>
					>)
				: [],
		};
	});
}

interface FrameSignature {
	readonly signature: string;
	readonly width: number;
	readonly height: number;
}

interface PreviewProbe {
	readonly canvasWidth: number;
	readonly canvasHeight: number;
	readonly rect: { x: number; y: number; width: number; height: number };
	readonly viewport: { width: number; height: number };
	/**
	 * False when the preview canvas presents through a live WebGPU surface
	 * (main-thread WASM compositor). WebView2's canvas snapshot APIs
	 * (`drawImage`, `createImageBitmap`, `toDataURL`) return a transparent
	 * buffer for that swapchain even though the compositor is presenting, so
	 * pixels must be sampled from the composited viewport instead.
	 */
	readonly snapshotReadable: boolean;
}

async function probePreviewCanvas(): Promise<PreviewProbe> {
	return browser.execute(() => {
		const button = document.querySelector<HTMLElement>(
			'[data-testid="preview-play-pause"]',
		);
		const scope = button?.closest(".panel") ?? document.body;
		const canvases = Array.from(scope.querySelectorAll("canvas")).filter(
			(canvas) => canvas.width > 0 && canvas.height > 0,
		);
		if (canvases.length === 0) throw new Error("preview canvas was not found");
		canvases.sort((a, b) => b.width * b.height - a.width * a.height);
		const canvas = canvases[0];
		let snapshotReadable = true;
		try {
			// A transferred canvas throws; a WebGPU canvas returns its context.
			if (canvas.getContext("webgpu")) snapshotReadable = false;
		} catch {
			snapshotReadable = true;
		}
		const rect = canvas.getBoundingClientRect();
		return {
			canvasWidth: canvas.width,
			canvasHeight: canvas.height,
			rect: {
				x: rect.x,
				y: rect.y,
				width: rect.width,
				height: rect.height,
			},
			viewport: {
				width: window.innerWidth,
				height: window.innerHeight,
			},
			snapshotReadable,
		};
	});
}

/** Viewport screenshot only when the canvas buffer itself is unreadable. */
async function capturePreviewScreenshot(
	probe: PreviewProbe,
): Promise<string | null> {
	if (probe.snapshotReadable) return null;
	return browser.takeScreenshot();
}

async function frameSignature(): Promise<FrameSignature> {
	const probe = await probePreviewCanvas();
	const screenshot = await capturePreviewScreenshot(probe);
	return browser.executeAsync(
		(
			shot: string | null,
			preview: PreviewProbe,
			done: (value: {
				signature: string;
				width: number;
				height: number;
			}) => void,
		) => {
			const hashBuffer = (buffer: HTMLCanvasElement) => {
				const context = buffer.getContext("2d", {
					willReadFrequently: true,
				});
				if (!context) throw new Error("2D readback context is unavailable");
				const data = context.getImageData(
					0,
					0,
					buffer.width,
					buffer.height,
				).data;
				let hash = 2166136261;
				const stride = Math.max(4, Math.floor(data.length / 8192) * 4);
				for (let i = 0; i < data.length; i += stride) {
					hash = Math.imul(hash ^ data[i], 16777619);
				}
				done({
					signature: `${buffer.width}x${buffer.height}:${hash}`,
					width: buffer.width,
					height: buffer.height,
				});
			};

			if (shot === null) {
				const canvases = Array.from(document.querySelectorAll("canvas"))
					.filter((canvas) => canvas.width > 0 && canvas.height > 0)
					.sort((a, b) => b.width * b.height - a.width * a.height);
				const canvas = canvases[0];
				if (!canvas) throw new Error("preview canvas was not found");
				const buffer = document.createElement("canvas");
				buffer.width = canvas.width;
				buffer.height = canvas.height;
				const context = buffer.getContext("2d", {
					willReadFrequently: true,
				});
				if (!context) throw new Error("2D readback context is unavailable");
				context.drawImage(canvas, 0, 0);
				hashBuffer(buffer);
				return;
			}

			const image = new Image();
			image.onload = () => {
				const scaleX = image.naturalWidth / preview.viewport.width;
				const scaleY = image.naturalHeight / preview.viewport.height;
				const sx = Math.max(
					0,
					Math.min(image.naturalWidth - 1, Math.round(preview.rect.x * scaleX)),
				);
				const sy = Math.max(
					0,
					Math.min(
						image.naturalHeight - 1,
						Math.round(preview.rect.y * scaleY),
					),
				);
				const sw = Math.max(
					1,
					Math.min(
						image.naturalWidth - sx,
						Math.round(preview.rect.width * scaleX),
					),
				);
				const sh = Math.max(
					1,
					Math.min(
						image.naturalHeight - sy,
						Math.round(preview.rect.height * scaleY),
					),
				);
				const buffer = document.createElement("canvas");
				buffer.width = sw;
				buffer.height = sh;
				const context = buffer.getContext("2d", {
					willReadFrequently: true,
				});
				if (!context) throw new Error("2D readback context is unavailable");
				context.drawImage(image, sx, sy, sw, sh, 0, 0, sw, sh);
				hashBuffer(buffer);
			};
			image.onerror = () => done({ signature: "", width: 0, height: 0 });
			image.src = `data:image/png;base64,${shot}`;
		},
		screenshot,
		probe,
	);
}

async function waitForStableFrame(timeout = 45_000): Promise<FrameSignature> {
	const started = Date.now();
	let last: FrameSignature | null = null;
	let stable = 0;
	while (Date.now() - started < timeout) {
		const current = await frameSignature();
		stable =
			last !== null && current.signature === last.signature ? stable + 1 : 0;
		last = current;
		if (stable >= 3) return current;
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	return last ?? { signature: "", width: 0, height: 0 };
}

interface FrameReadback {
	readonly dataUrl: string;
	readonly stats: FrameStats;
}

async function readFramePixels(): Promise<FrameReadback> {
	const probe = await probePreviewCanvas();
	const screenshot = await capturePreviewScreenshot(probe);
	const result = await browser.executeAsync(
		(
			shot: string | null,
			preview: PreviewProbe,
			done: (value: FrameReadback | null) => void,
		) => {
			const compute = (buffer: HTMLCanvasElement) => {
				const context = buffer.getContext("2d", {
					willReadFrequently: true,
				});
				if (!context) throw new Error("2D readback context is unavailable");
				const { width, height } = buffer;
				const data = context.getImageData(0, 0, width, height).data;
				const cols = 32;
				const rows = 16;
				const cells = new Float64Array(cols * rows);
				const counts = new Uint32Array(cols * rows);
				const unique = new Set<number>();
				let sumR = 0;
				let sumG = 0;
				let sumB = 0;
				let sumLum = 0;
				let sumLumSq = 0;
				let alphaMin = 255;
				const pixelCount = width * height;
				for (let y = 0; y < height; y += 1) {
					const row = Math.min(rows - 1, Math.floor((y * rows) / height));
					for (let x = 0; x < width; x += 1) {
						const offset = (y * width + x) * 4;
						const r = data[offset];
						const g = data[offset + 1];
						const b = data[offset + 2];
						const a = data[offset + 3];
						sumR += r;
						sumG += g;
						sumB += b;
						const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
						sumLum += lum;
						sumLumSq += lum * lum;
						if (a < alphaMin) alphaMin = a;
						const col = Math.min(cols - 1, Math.floor((x * cols) / width));
						const cell = row * cols + col;
						cells[cell] += lum;
						counts[cell] += 1;
						if (unique.size < 8192) {
							unique.add(((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3));
						}
					}
				}
				const luminance = Array.from(cells, (total, index) =>
					counts[index] > 0 ? total / counts[index] : 0,
				);
				const meanLum = sumLum / pixelCount;
				const centerOffset =
					(Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
				return {
					dataUrl: buffer.toDataURL("image/png"),
					stats: {
						width,
						height,
						mean: [sumR / pixelCount, sumG / pixelCount, sumB / pixelCount] as [
							number,
							number,
							number,
						],
						luminanceStdDev: Math.sqrt(
							Math.max(0, sumLumSq / pixelCount - meanLum * meanLum),
						),
						uniqueColors: unique.size,
						centerPixel: Array.from(data.slice(centerOffset, centerOffset + 4)),
						alphaMin,
						grid: { cols, rows, luminance },
					},
				};
			};

			if (shot === null) {
				const canvases = Array.from(document.querySelectorAll("canvas"))
					.filter((canvas) => canvas.width > 0 && canvas.height > 0)
					.sort((a, b) => b.width * b.height - a.width * a.height);
				const canvas = canvases[0];
				if (!canvas) throw new Error("preview canvas was not found");
				const buffer = document.createElement("canvas");
				buffer.width = canvas.width;
				buffer.height = canvas.height;
				const context = buffer.getContext("2d", {
					willReadFrequently: true,
				});
				if (!context) throw new Error("2D readback context is unavailable");
				context.drawImage(canvas, 0, 0);
				done(compute(buffer));
				return;
			}

			const image = new Image();
			image.onload = () => {
				const scaleX = image.naturalWidth / preview.viewport.width;
				const scaleY = image.naturalHeight / preview.viewport.height;
				const sx = Math.max(
					0,
					Math.min(image.naturalWidth - 1, Math.round(preview.rect.x * scaleX)),
				);
				const sy = Math.max(
					0,
					Math.min(
						image.naturalHeight - 1,
						Math.round(preview.rect.y * scaleY),
					),
				);
				const sw = Math.max(
					1,
					Math.min(
						image.naturalWidth - sx,
						Math.round(preview.rect.width * scaleX),
					),
				);
				const sh = Math.max(
					1,
					Math.min(
						image.naturalHeight - sy,
						Math.round(preview.rect.height * scaleY),
					),
				);
				const buffer = document.createElement("canvas");
				buffer.width = sw;
				buffer.height = sh;
				const context = buffer.getContext("2d", {
					willReadFrequently: true,
				});
				if (!context) throw new Error("2D readback context is unavailable");
				context.drawImage(image, sx, sy, sw, sh, 0, 0, sw, sh);
				done(compute(buffer));
			};
			image.onerror = () => done(null);
			image.src = `data:image/png;base64,${shot}`;
		},
		screenshot,
		probe,
	);
	if (!result) throw new Error("preview screenshot decode failed");
	return result;
}

async function waitForAdaptiveSolverEvidence(
	timeout = 120_000,
): Promise<boolean> {
	try {
		await browser.waitUntil(
			async () => {
				const evidence = await readRuntimeEvidence();
				return (
					evidence.perf.some((event) => event.stage === "solverPhases") ||
					evidence.trace.some(
						(event) =>
							event.stage === "frame-passes" && Number(event.passes) > 0,
					)
				);
			},
			{
				timeout,
				interval: 500,
				timeoutMsg:
					"Adaptive runtime produced no solver or frame-pass evidence",
			},
		);
		return true;
	} catch {
		return false;
	}
}

const PROJECTION_SLUGS: Record<string, string> = {
	Wide: "wide",
	"Ultra wide": "ultra-wide",
	"Little planet": "little-planet",
	Dewarp: "dewarp",
	"ERP (2:1)": "erp",
};

/** The projection select is the combobox whose value is a known preset label. */
async function readProjectionLabel(): Promise<string> {
	const label = await browser.execute((known: string[]) => {
		const comboboxes = Array.from(
			document.querySelectorAll<HTMLElement>('button[role="combobox"]'),
		);
		const trigger = comboboxes.find((node) => {
			const text = (node.textContent ?? "").trim();
			return known.includes(text);
		});
		return trigger ? (trigger.textContent ?? "").trim() : "";
	}, Object.keys(PROJECTION_SLUGS));
	if (!label) {
		throw new Error(
			`panorama projection control is unavailable (expected one of: ${Object.keys(PROJECTION_SLUGS).join(", ")})`,
		);
	}
	return label;
}

async function chooseProjection(
	currentLabel: string,
	nextLabel: string,
): Promise<void> {
	const trigger = await $(
		`//button[@role="combobox" and normalize-space(.)="${currentLabel}"]`,
	);
	await trigger.waitForClickable({ timeout: 30_000 });
	await trigger.click();
	const option = await $(
		`//*[@role="option" and normalize-space(.)="${nextLabel}"]`,
	);
	await option.waitForExist({ timeout: 15_000 });
	await option.click();
	await $(
		`//button[@role="combobox" and normalize-space(.)="${nextLabel}"]`,
	).waitForExist({ timeout: 15_000 });
}

async function captureFrame(
	plan: CapturePlan,
	mode: StitchModeName,
	index: number,
	requireChange = true,
): Promise<CapturedFrame> {
	const seconds = plan.times[index];
	const before = await frameSignature();
	const settle = await seekTo(seconds, plan.fps);
	if (requireChange) {
		// Providers present the seeked frame asynchronously (the Adaptive path
		// solves on the GPU before presenting). Waiting only for "stable" can
		// sample the still-visible previous frame, so wait for the change first.
		await browser.waitUntil(
			async () => (await frameSignature()).signature !== before.signature,
			{
				timeout: 30_000,
				interval: 150,
				timeoutMsg:
					`preview frame did not change after seeking ${mode} sample ${index} ` +
					`to ${seconds.toFixed(3)}s (timecode ${settle.text})`,
			},
		);
	}
	const fresh = await waitForStableFrame();
	if (requireChange && fresh.signature === before.signature) {
		throw new Error(
			`preview frame did not change after seeking ${mode} sample ${index} to ${seconds.toFixed(3)}s ` +
				`(timecode ${settle.text}, ${fresh.width}x${fresh.height})`,
		);
	}
	const frame = await readFramePixels();
	const projectionLabel = await readProjectionLabel();
	const slug = PROJECTION_SLUGS[projectionLabel] ?? "projection";
	const name = `${plan.label}-${mode}-${slug}-${String(index).padStart(2, "0")}`;
	const pngPath = join(plan.outputDir, `${name}.png`);
	writeFileSync(pngPath, Buffer.from(frame.dataUrl.split(",")[1], "base64"));
	const screenshotPath = join(plan.outputDir, `${name}-screen.png`);
	writeFileSync(
		screenshotPath,
		Buffer.from(await browser.takeScreenshot(), "base64"),
	);
	return {
		label: plan.label,
		mode,
		index,
		seconds,
		timecode: settle.text,
		uiStitchMode:
			(await $("[data-stitch-mode]").getAttribute("data-stitch-mode")) ?? "",
		projectionLabel,
		png: pngPath,
		screenshot: screenshotPath,
		stats: frame.stats,
	};
}

/** Fails with a message that names the exact frame or transition under test. */
function assert(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

function assertFrameIsReal(frame: CapturedFrame): void {
	const { stats } = frame;
	const where = `${frame.mode} sample ${frame.index}`;
	assert(stats.width > 0, `${where} produced no canvas width`);
	assert(stats.height > 0, `${where} produced no canvas height`);
	assert(stats.alphaMin === 255, `${where} canvas has transparent pixels`);
	assert(
		stats.uniqueColors > 64,
		`${where} frame is nearly uniform (uniqueColors=${stats.uniqueColors})`,
	);
	assert(
		stats.luminanceStdDev > 2,
		`${where} frame is nearly flat (luminanceStdDev=${stats.luminanceStdDev.toFixed(3)})`,
	);
}

export function registerActualMediaCaptureSuite(
	options: CaptureSuiteOptions,
): void {
	const plan = resolveCapturePlan(options);
	if (!plan) {
		describe.skip(`${options.suiteTitle} (SEAM_FIXTURE unset)`, () => {
			it("requires real media", () => undefined);
		});
		return;
	}

	describe(options.suiteTitle, () => {
		const captured: CapturedFrame[] = [];
		let adaptiveEvidence: RuntimeEvidence = { perf: [], trace: [] };
		let adaptiveEvidenceAtStart: RuntimeEvidence = { perf: [], trace: [] };
		let playback: {
			before: string;
			after: string;
			secondsBefore: number;
			secondsAfter: number;
			canvasChanged: boolean;
		} | null = null;
		let projection: {
			base: CapturedFrame;
			alternate: CapturedFrame;
			restored: CapturedFrame;
			baseLabel: string;
			alternateLabel: string;
		} | null = null;

		before(async () => {
			await browser.setWindowSize(1600, 1000);
			await clearAppState();
			await applyLocale(plan.locale);
			await openNewProject();
			await verifyFixtureResolution(plan.fixtureName, plan.fixturePath);
			if (process.env.SEAM_IMPORT_MODE === "button") {
				// The host was launched with VITE_RIMECUT_CAPTURE_MEDIA_PATH, so the
				// import button resolves the fixture through the native picker path.
				const importButton = await $(MEDIA_IMPORT_BUTTON_SELECTOR);
				await importButton.waitForClickable({ timeout: 30_000 });
				await importButton.click();
			} else {
				await importMedia(plan.fixtureName, true);
			}
			await waitForMediaItem(240_000);
			await addClipToTimeline();
			const clip = await $('[data-testid="timeline-element"]');
			await clip.waitForExist({ timeout: 30_000 });
			await clip.click();
			const panoramaTab = await $('[data-testid="properties-tab-panorama"]');
			await panoramaTab.waitForExist({ timeout: 180_000 });
			if ((await panoramaTab.getAttribute("aria-pressed")) !== "true") {
				await panoramaTab.click();
			}
			await enableRuntimeEvidence();
		});

		it("captures the requested stitch-mode sequence from real media", async function () {
			this.timeout(3_600_000);

			const adaptiveModeSelected = plan.modes.includes("nn-features");
			adaptiveEvidenceAtStart = await readRuntimeEvidence();
			for (const mode of plan.modes) {
				await selectStitchMode(mode);
				if (mode === "nn-features") {
					const ready = await waitForAdaptiveSolverEvidence();
					if (!ready) {
						// Keep capturing; the evidence assertion below reports the miss
						// with pixel-level context instead of hanging the run.
						await browser.pause(2000);
					}
				} else {
					await browser.pause(1000);
				}
				for (const index of plan.indices) {
					captured.push(await captureFrame(plan, mode, index));
				}
				if (mode === "nn-features") {
					adaptiveEvidence = await readRuntimeEvidence();
				}
			}
			if (!adaptiveModeSelected) {
				adaptiveEvidence = await readRuntimeEvidence();
			}

			// Play/seek validation on the final mode: playback must advance the
			// visible time and change the presented frame, then pause cleanly.
			await selectStitchMode("direct");
			const lastIndex = plan.indices[plan.indices.length - 1];
			await seekTo(plan.times[lastIndex], plan.fps);
			const beforeSignature = await frameSignature();
			const beforeText = await readVisibleTimecode();
			const playButton = await $(PREVIEW_PLAY_PAUSE);
			await playButton.waitForClickable({ timeout: 15_000 });
			await playButton.click();
			let afterText = beforeText;
			await browser.waitUntil(
				async () => {
					afterText = await readVisibleTimecode();
					const beforeSeconds = parseTimecodeSeconds(beforeText, plan.fps);
					const afterSeconds = parseTimecodeSeconds(afterText, plan.fps);
					return (
						beforeSeconds !== null &&
						afterSeconds !== null &&
						afterSeconds - beforeSeconds >= 0.25
					);
				},
				{
					timeout: 15_000,
					interval: 100,
					timeoutMsg: `preview playback did not advance from ${beforeText}`,
				},
			);
			await playButton.click();
			await browser.waitUntil(
				async () => {
					const first = await frameSignature();
					await browser.pause(300);
					const second = await frameSignature();
					return first.signature === second.signature;
				},
				{ timeout: 10_000, interval: 200, timeoutMsg: "preview did not pause" },
			);
			const afterSignature = await frameSignature();
			playback = {
				before: beforeText,
				after: afterText,
				secondsBefore: parseTimecodeSeconds(beforeText, plan.fps) ?? 0,
				secondsAfter: parseTimecodeSeconds(afterText, plan.fps) ?? 0,
				canvasChanged: beforeSignature.signature !== afterSignature.signature,
			};

			// Projection validation: switch to Little planet and back to the
			// original preset while paused, proving projection changes reach the
			// presented frame.
			await seekTo(plan.times[plan.indices[0]], plan.fps);
			const baseProjectionLabel = await readProjectionLabel();
			// The seek above already presented this sample, and `captureFrame`
			// seeks to the same time again — requiring the signature to change
			// would wait forever on a deterministic Direct frame.
			const base = await captureFrame(plan, "direct", plan.indices[0], false);
			const alternateProjectionLabel =
				baseProjectionLabel === "Little planet" ? "Wide" : "Little planet";
			await chooseProjection(baseProjectionLabel, alternateProjectionLabel);
			const alternate = await captureFrame(
				plan,
				"direct",
				plan.indices[0],
				false,
			);
			await chooseProjection(alternateProjectionLabel, baseProjectionLabel);
			const restored = await captureFrame(
				plan,
				"direct",
				plan.indices[0],
				false,
			);
			projection = {
				base,
				alternate,
				restored,
				baseLabel: baseProjectionLabel,
				alternateLabel: alternateProjectionLabel,
			};

			const adaptiveFrames = captured.filter(
				(frame) => frame.mode === "nn-features",
			);
			const directFrames = captured.filter((frame) => frame.mode === "direct");
			const firstDirect = directFrames.filter(
				(_, position) => position < plan.indices.length,
			);
			const lastDirect = directFrames.filter(
				(_, position) => position >= directFrames.length - plan.indices.length,
			);

			const contrast: Array<{ index: number; difference: number }> = [];
			for (const adaptive of adaptiveFrames) {
				const direct = firstDirect.find(
					(frame) => frame.index === adaptive.index,
				);
				if (!direct) continue;
				contrast.push({
					index: adaptive.index,
					difference: meanAbsGridDifference(
						adaptive.stats.grid,
						direct.stats.grid,
					),
				});
			}

			const repeat: Array<{ index: number; difference: number }> = [];
			for (const frame of lastDirect) {
				const first = firstDirect.find((entry) => entry.index === frame.index);
				if (!first) continue;
				repeat.push({
					index: frame.index,
					difference: meanAbsGridDifference(first.stats.grid, frame.stats.grid),
				});
			}

			const solverPhases = adaptiveEvidence.perf.filter(
				(event) => event.stage === "solverPhases",
			);
			const invokeReturned = adaptiveEvidence.perf.filter(
				(event) => event.stage === "invokeReturned",
			);
			const framePassEvents = adaptiveEvidence.trace.filter(
				(event) => event.stage === "frame-passes",
			);
			const adaptiveEventCount =
				adaptiveEvidence.perf.length -
				adaptiveEvidenceAtStart.perf.length +
				framePassEvents.length;

			const projectionDifference = projection
				? meanAbsGridDifference(
						projection.base.stats.grid,
						projection.alternate.stats.grid,
					)
				: 0;
			const projectionRestore = projection
				? meanAbsGridDifference(
						projection.base.stats.grid,
						projection.restored.stats.grid,
					)
				: Number.POSITIVE_INFINITY;

			const summary = {
				fixture: plan.fixtureName,
				fixturePath: plan.fixturePath,
				duration: plan.duration,
				fps: plan.fps,
				locale: plan.locale,
				modes: plan.modes,
				sampleTimes: plan.times,
				sampledIndices: plan.indices,
				outputDir: plan.outputDir,
				frames: captured.map((frame) => ({
					mode: frame.mode,
					index: frame.index,
					seconds: frame.seconds,
					timecode: frame.timecode,
					uiStitchMode: frame.uiStitchMode,
					projectionLabel: frame.projectionLabel,
					png: frame.png,
					screenshot: frame.screenshot,
					stats: frame.stats,
				})),
				adaptiveEvidence: {
					solverPhases: solverPhases.length,
					invokeReturned: invokeReturned.length,
					framePasses: framePassEvents.length,
					events: adaptiveEvidence.perf,
					trace: adaptiveEvidence.trace,
				},
				comparisons: {
					adaptiveVsDirect: contrast,
					directRepeat: repeat,
				},
				playback,
				projection: projection
					? {
							baseLabel: projection.baseLabel,
							alternateLabel: projection.alternateLabel,
							base: projection.base.png,
							alternate: projection.alternate.png,
							restored: projection.restored.png,
							alternateDifference: projectionDifference,
							restoreDifference: projectionRestore,
						}
					: null,
			};
			writeFileSync(
				join(plan.outputDir, `${plan.label}-capture-summary.json`),
				`${JSON.stringify(summary, null, 2)}\n`,
			);

			for (const frame of captured) assertFrameIsReal(frame);

			if (plan.modes.includes("nn-features") && plan.requireAdaptiveEvidence) {
				assert(
					adaptiveEventCount > 0,
					"Adaptive mode produced no solver or frame-pass runtime evidence",
				);
				assert(
					solverPhases.length > 0,
					"Adaptive mode never invoked the native CPU solver",
				);
				assert(
					invokeReturned.length > 0,
					"Adaptive solver invocation never returned",
				);
				assert(
					solverPhases.some(
						(event) =>
							Number.isFinite(Number(event.phaseTotalMs)) ||
							Number.isFinite(Number(event.nativeDurationMs)),
					),
					"Adaptive solver reported no measured phase timing",
				);
				assert(
					framePassEvents.length > 0,
					"Adaptive host never emitted program passes",
				);
				for (const sample of contrast) {
					assert(
						sample.difference > 0.5,
						`Adaptive frame ${sample.index} is pixel-identical to Direct (solver evidence claims Adaptive ran)`,
					);
				}
			}

			for (const sample of repeat) {
				assert(
					sample.difference <= 3,
					`Direct frame ${sample.index} changed after the Adaptive round trip (difference ${sample.difference.toFixed(3)})`,
				);
			}

			assert(playback !== null, "playback evidence was not captured");
			assert(
				playback.canvasChanged,
				"playback did not change the presented frame",
			);
			assert(
				playback.secondsAfter > playback.secondsBefore,
				"playback did not advance the visible timecode",
			);
			assert(projection !== null, "projection evidence was not captured");
			assert(
				projectionDifference > 1,
				`switching projection to ${projection.alternateLabel} did not change the presented frame`,
			);
			assert(
				projectionRestore <= 3,
				`projection did not return to the ${projection.baseLabel} baseline (difference ${projectionRestore.toFixed(3)})`,
			);
		});
	});
}
