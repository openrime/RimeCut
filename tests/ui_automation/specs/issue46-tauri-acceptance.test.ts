import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ALL_FORMATS, BufferSource, Input } from "mediabunny";
import type { EditorCore } from "../../../apps/web/src/core";
import {
	addClipToTimeline,
	clearAppState,
	getTestPlatform,
	importMedia,
	openNewProject,
	waitForMediaItem,
} from "../helpers/editor";
import { captureMacWindowViewport } from "../helpers/mac-window-capture";
import {
	clickPreviewPlayPause,
	readPreviewTimecode,
	seekPreviewTimecode,
	waitForPreviewTimeAtLeast,
} from "../helpers/windows-preview";

type TraceEvent = {
	method: string;
	direction: "request" | "response" | "event";
	at: number;
	eventType?: string;
	frameCount?: number;
	jobId?: string;
};
type PreviewPatch = { data: number[]; at: number };
type WorkerTraceWindow = Window & {
	__issue46Trace?: {
		events: TraceEvent[];
		resumeFilmstrip(): void;
		restore(): void;
	};
	__rimecutEditor?: EditorCore;
};
type AcceptanceCapabilities = {
	webgpu: boolean;
	decoders: Array<{
		name: string;
		codec: string;
		supported: boolean;
		acceleration: VideoDecoderConfig["hardwareAcceleration"] | null;
	}>;
	unsupported: string[];
};

const resultsDir = resolve(process.env.RIMECUT_E2E_RESULTS || "./e2e-results");
const reportPath = join(resultsDir, "issue46-tauri-acceptance.json");
const NORMAL = "issue46-normal-180s.mp4";
const PANORAMA = "issue46-panorama-180s.mp4";
const report: Record<string, unknown> = {};

function writeReport(name: string, value: unknown) {
	report[name] = value;
	writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
}

async function probeAcceptanceCapabilities() {
	const fixtureRoot = process.env.RIMECUT_E2E_FIXTURES;
	if (!fixtureRoot) throw new Error("RIMECUT_E2E_FIXTURES is not set");
	const fixtures = await Promise.all(
		[NORMAL, PANORAMA].map(async (name) => {
			const input = new Input({
				source: new BufferSource(readFileSync(join(fixtureRoot, name))),
				formats: ALL_FORMATS,
			});
			try {
				const track = await input.getPrimaryVideoTrack();
				const config = await track?.getDecoderConfig();
				if (!config)
					throw new Error(`${name}: fixture has no video decoder config`);
				const { description, ...settings } = config;
				const bytes = description
					? ArrayBuffer.isView(description)
						? new Uint8Array(
								description.buffer,
								description.byteOffset,
								description.byteLength,
							)
						: new Uint8Array(description)
					: null;
				return {
					name,
					settings,
					description: bytes ? Array.from(bytes) : null,
				};
			} finally {
				input.dispose();
			}
		}),
	);
	const capabilities = await browser.executeAsync<
		AcceptanceCapabilities | { error: string },
		[typeof fixtures]
	>((fixtures, done) => {
		const probe = async (): Promise<AcceptanceCapabilities> => {
			const webgpu = Boolean(await navigator.gpu?.requestAdapter());
			const decoders = await Promise.all(
				fixtures.map(async ({ name, settings, description }) => {
					if (typeof VideoDecoder !== "undefined") {
						for (const mode of [
							"prefer-hardware",
							"no-preference",
							"prefer-software",
						] as const) {
							const result = await VideoDecoder.isConfigSupported({
								...settings,
								description: description
									? new Uint8Array(description)
									: undefined,
								hardwareAcceleration: mode,
							});
							if (result.supported)
								return {
									name,
									codec: settings.codec,
									supported: true,
									acceleration: mode,
								};
						}
					}
					return {
						name,
						codec: settings.codec,
						supported: false,
						acceleration: null,
					};
				}),
			);
			const unsupported = [
				...(!webgpu ? ["WebGPU adapter unavailable"] : []),
				...decoders
					.filter((decoder) => !decoder.supported)
					.map(({ name, codec }) => `${name}: ${codec} decoder unavailable`),
			];
			return { webgpu, decoders, unsupported };
		};
		void probe().then(done, (error: unknown) => done({ error: String(error) }));
	}, fixtures);
	if ("error" in capabilities) throw new Error(capabilities.error);
	return capabilities;
}

async function installTrace(mode: "trace" | "cancel" | "hold" | "hold-before") {
	await browser.execute((mode: string) => {
		const target = window as WorkerTraceWindow;
		target.__issue46Trace?.restore();
		const events: TraceEvent[] = [];
		const workers = new WeakMap<
			Worker,
			{
				pending: Map<
					number,
					{ method: string; frameCount?: number; jobId?: string }
				>;
				jobFrames: Map<string, number>;
			}
		>();
		const attached: Array<{
			worker: Worker;
			listener: (event: MessageEvent) => void;
		}> = [];
		const original = Worker.prototype.postMessage;
		const record = (event: TraceEvent) => events.push(event);
		const editor = target.__rimecutEditor;
		if (!editor) throw new Error("E2E editor bridge is unavailable");
		let previewSeen = false;
		let deletionRequested = false;
		const filmstripPulls = new Map<string, number>();
		let releasePull: (() => void) | undefined;
		let holding = mode === "hold" || mode === "hold-before";
		const resumeFilmstrip = () => {
			holding = false;
			releasePull?.();
			releasePull = undefined;
		};
		const unsubscribePreview = editor.renderer.subscribePresentedSourceFrames(
			() => {
				queueMicrotask(() => {
					if (previewSeen) return;
					const scene = editor.scenes.getActiveScene();
					const hasPresentedVideo = [
						scene.tracks.main,
						...scene.tracks.overlay,
					].some((track) =>
						track.elements.some(
							(element) =>
								element.type === "video" &&
								editor.renderer.getPresentedSourceFrame(element.id) !==
									undefined,
						),
					);
					const panel = Array.from(
						document.querySelectorAll<HTMLElement>(".panel"),
					).find((element) =>
						element.querySelector('[data-testid="preview-play-pause"]'),
					);
					if (
						hasPresentedVideo &&
						panel?.querySelector("canvas")?.style.opacity === "1"
					) {
						previewSeen = true;
						record({
							method: "previewPresented",
							direction: "event",
							at: performance.now(),
						});
					}
				});
			},
		);
		Worker.prototype.postMessage = function (message, transfer) {
			if (
				!message ||
				typeof message !== "object" ||
				!("method" in message) ||
				typeof message.method !== "string" ||
				!message.method.startsWith("thumbnail")
			) {
				return Reflect.apply(original, this, [message, transfer]);
			}
			let state = workers.get(this);
			if (!state) {
				state = { pending: new Map(), jobFrames: new Map() };
				workers.set(this, state);
				const owner = state;
				const listener = (event: MessageEvent) => {
					const response = event.data;
					if (
						!response ||
						typeof response !== "object" ||
						response.kind !== "response" ||
						typeof response.id !== "number"
					)
						return;
					const request = owner.pending.get(response.id);
					if (!request) return;
					owner.pending.delete(response.id);
					let jobId = request.jobId;
					if (
						request.method === "thumbnailStart" &&
						response.ok === true &&
						typeof response.value === "string"
					) {
						jobId = response.value;
						if (request.frameCount !== undefined)
							owner.jobFrames.set(jobId, request.frameCount);
					}
					const frameCount =
						request.frameCount ??
						(jobId ? owner.jobFrames.get(jobId) : undefined);
					const value = response.value;
					const eventType =
						value &&
						typeof value === "object" &&
						"type" in value &&
						typeof value.type === "string"
							? value.type
							: undefined;
					record({
						method: request.method,
						direction: "response",
						at: performance.now(),
						...(jobId ? { jobId } : {}),
						...(frameCount === undefined ? {} : { frameCount }),
						...(eventType ? { eventType } : {}),
					});
					if (
						mode === "cancel" &&
						!deletionRequested &&
						request.method === "thumbnailNext" &&
						(frameCount ?? 0) > 1 &&
						eventType === "frame"
					) {
						deletionRequested = true;
						queueMicrotask(() => {
							const scene = editor.scenes.getActiveScene();
							const elements = [
								scene.tracks.main,
								...scene.tracks.overlay,
							].flatMap((track) =>
								track.elements
									.filter((element) => element.type === "video")
									.map((element) => ({
										trackId: track.id,
										elementId: element.id,
									})),
							);
							void editor.timeline
								.deleteElements({ elements })
								.catch((error: unknown) => {
									record({
										method: "clipDeleteFailed",
										direction: "event",
										at: performance.now(),
										eventType: String(error),
									});
								});
						});
					}
				};
				this.addEventListener("message", listener);
				attached.push({ worker: this, listener });
			}
			const payload =
				"payload" in message &&
				message.payload &&
				typeof message.payload === "object"
					? message.payload
					: {};
			const request = {
				method: message.method,
				...(message.method === "thumbnailStart" &&
				"request" in payload &&
				payload.request &&
				typeof payload.request === "object" &&
				"targetFrameCount" in payload.request &&
				typeof payload.request.targetFrameCount === "number"
					? { frameCount: payload.request.targetFrameCount }
					: {}),
				...(message.method !== "thumbnailStart" &&
				"jobId" in payload &&
				typeof payload.jobId === "string"
					? {
							jobId: payload.jobId,
							frameCount: state.jobFrames.get(payload.jobId),
						}
					: {}),
			};
			state.pending.set(message.id, request);
			record({
				method: request.method,
				direction: "request",
				at: performance.now(),
				...(request.jobId ? { jobId: request.jobId } : {}),
				...(request.frameCount === undefined
					? {}
					: { frameCount: request.frameCount }),
			});
			if (holding && request.method === "thumbnailNext" && request.jobId) {
				const pulls = (filmstripPulls.get(request.jobId) ?? 0) + 1;
				filmstripPulls.set(request.jobId, pulls);
				// The first pull returns the plan. The second starts filling the atlas.
				const allowedPulls = mode === "hold-before" ? 1 : 2;
				if (pulls > allowedPulls && (request.frameCount ?? 0) > 1) {
					releasePull = () =>
						Reflect.apply(original, this, [message, transfer]);
					return;
				}
			}
			return Reflect.apply(original, this, [message, transfer]);
		};
		Object.defineProperty(target, "__issue46Trace", {
			configurable: true,
			value: {
				events,
				resumeFilmstrip,
				restore() {
					resumeFilmstrip();
					unsubscribePreview();
					Worker.prototype.postMessage = original;
					for (const { worker, listener } of attached)
						worker.removeEventListener("message", listener);
					delete target.__issue46Trace;
				},
			},
		});
	}, mode);
}

async function traceEvents(): Promise<TraceEvent[]> {
	return browser.execute(
		() => (window as WorkerTraceWindow).__issue46Trace?.events ?? [],
	);
}

async function samplePreview(): Promise<PreviewPatch | null> {
	const rect = await browser.execute(() => {
		const panel = Array.from(
			document.querySelectorAll<HTMLElement>(".panel"),
		).find((element) =>
			element.querySelector('[data-testid="preview-play-pause"]'),
		);
		const canvas = panel?.querySelector("canvas");
		if (!canvas) return null;
		const { x, y, width, height } = canvas.getBoundingClientRect();
		return {
			x,
			y,
			width,
			height,
			windowWidth: innerWidth,
			windowHeight: innerHeight,
		};
	});
	if (!rect || rect.width <= 0 || rect.height <= 0) return null;
	const screenshot =
		getTestPlatform() === "macos"
			? await captureMacWindowViewport()
			: await browser.takeScreenshot();
	const result = await browser.executeAsync(
		(
			base64: string,
			box: typeof rect,
			done: (value: PreviewPatch | { error: string }) => void,
		) => {
			const image = new Image();
			image.onerror = () =>
				done({ error: "Preview screenshot could not be decoded" });
			image.onload = () => {
				try {
					const left = Math.max(
						0,
						Math.min(
							image.naturalWidth - 32,
							Math.round(
								((box.x + box.width / 2 - 16) * image.naturalWidth) /
									box.windowWidth,
							),
						),
					);
					const top = Math.max(
						0,
						Math.min(
							image.naturalHeight - 32,
							Math.round(
								((box.y + box.height / 2 - 16) * image.naturalHeight) /
									box.windowHeight,
							),
						),
					);
					const canvas = document.createElement("canvas");
					canvas.width = canvas.height = 32;
					const context = canvas.getContext("2d", { willReadFrequently: true });
					if (!context)
						throw new Error("Screenshot readback requires a 2D canvas");
					context.drawImage(image, left, top, 32, 32, 0, 0, 32, 32);
					const rgba = context.getImageData(0, 0, 32, 32).data;
					const data: number[] = [];
					for (let index = 0; index < rgba.length; index += 4)
						data.push(rgba[index], rgba[index + 1], rgba[index + 2]);
					done({ data, at: performance.now() });
				} catch (error) {
					done({ error: String(error) });
				}
			};
			image.src = `data:image/png;base64,${base64}`;
		},
		screenshot,
		rect,
	);
	if ("error" in result) throw new Error(result.error);
	return result;
}

function patchChanged(a: PreviewPatch | null, b: PreviewPatch | null): boolean {
	if (!a || !b || a.data.length !== b.data.length) return false;
	let difference = 0;
	let changedPixels = 0;
	for (let index = 0; index < a.data.length; index += 3) {
		const delta =
			Math.abs(a.data[index] - b.data[index]) +
			Math.abs(a.data[index + 1] - b.data[index + 1]) +
			Math.abs(a.data[index + 2] - b.data[index + 2]);
		difference += delta;
		if (delta > 36) changedPixels++;
	}
	return (
		difference / a.data.length > 8 && changedPixels / (a.data.length / 3) > 0.15
	);
}

async function stripState() {
	return browser.execute(() => {
		const canvas = document.querySelector(
			'[data-testid="timeline-element"] canvas',
		);
		const backdrop = canvas?.parentElement?.parentElement;
		const backdropStyle = backdrop && getComputedStyle(backdrop);
		const pixels = canvas
			?.getContext("2d")
			?.getImageData(0, 0, canvas.width, canvas.height).data;
		let sampled = 0;
		let opaque = 0;
		if (pixels)
			for (let index = 3; index < pixels.length; index += 64) {
				sampled++;
				if (pixels[index] >= 240) opaque++;
			}
		return {
			visible: Boolean(canvas),
			hasMutedUnderlay:
				backdropStyle?.backgroundImage === "none" &&
				backdropStyle.backgroundColor !== "rgba(0, 0, 0, 0)",
			width: canvas?.width ?? 0,
			height: canvas?.height ?? 0,
			sampledRatio: sampled ? opaque / sampled : 0,
			atlasBytes: (canvas?.width ?? 0) * (canvas?.height ?? 0) * 4,
		};
	});
}

async function beginEditor({
	mainThread = false,
	cancelAfterFirstFrame = false,
	holdAfterFirstFrame = false,
} = {}) {
	await browser.url("/projects");
	await clearAppState();
	await openNewProject();
	if (mainThread) {
		await browser.execute(() => {
			const panel = Array.from(
				document.querySelectorAll<HTMLElement>(".panel"),
			).find((element) =>
				element.querySelector('[data-testid="preview-play-pause"]'),
			);
			const toggle = panel?.querySelector<HTMLButtonElement>(
				"button[aria-pressed]",
			);
			if (!toggle || toggle.disabled)
				throw new Error("Scope monitor toggle is unavailable");
			if (toggle.getAttribute("aria-pressed") !== "true") toggle.click();
		});
		await browser.waitUntil(
			() =>
				browser.execute(() =>
					Array.from(document.querySelectorAll(".panel")).some(
						(panel) =>
							panel.querySelector('[data-testid="preview-play-pause"]') &&
							panel.querySelector('button[aria-pressed="true"]'),
					),
				),
			{
				timeout: 15_000,
				timeoutMsg: "Scope monitor did not select the main-thread preview",
			},
		);
	}
	await installTrace(
		holdAfterFirstFrame ? "hold" : cancelAfterFirstFrame ? "cancel" : "trace",
	);
}

async function verifyPreviewFirst(
	name: string,
	seconds: number,
	mainThread = false,
	holdAfterFirstFrame = false,
) {
	await beginEditor({ mainThread, holdAfterFirstFrame });
	await importMedia(name, false);
	await waitForMediaItem();
	await addClipToTimeline();
	if (holdAfterFirstFrame) {
		try {
			const zoomOut = $(
				'[aria-label="Zoom out timeline"], [aria-label="缩小时间线"]',
			);
			let zoomSteps = 0;
			await browser.waitUntil(
				async () => {
					const strip = await stripState();
					// A small viewport can initially show only cells in the first sample interval.
					if (strip.sampledRatio >= 0.95 && zoomSteps < 3) {
						await zoomOut.click();
						zoomSteps++;
					}
					return strip.sampledRatio > 0 && strip.sampledRatio < 0.95;
				},
				{
					timeout: 30_000,
					timeoutMsg: "Expected a partially populated filmstrip",
				},
			);
			expect((await stripState()).hasMutedUnderlay).toBe(true);
		} finally {
			await browser.execute(() =>
				(window as WorkerTraceWindow).__issue46Trace?.resumeFilmstrip(),
			);
		}
	}
	const started = Date.now();
	let firstPreviewAt: number | null = null;
	let firstThumbnailFrameAt: number | null = null;
	let thumbnailCompleteAt: number | null = null;
	while (
		Date.now() - started < 120_000 &&
		(firstPreviewAt === null || thumbnailCompleteAt === null)
	) {
		const events = await traceEvents();
		firstPreviewAt ??=
			events.find((event) => event.method === "previewPresented")?.at ?? null;
		const stream = events.filter((event) => (event.frameCount ?? 0) > 1);
		firstThumbnailFrameAt ??=
			stream.find(
				(event) =>
					event.method === "thumbnailNext" &&
					event.direction === "response" &&
					event.eventType === "frame",
			)?.at ?? null;
		thumbnailCompleteAt ??=
			stream.find(
				(event) =>
					event.method === "thumbnailNext" &&
					event.direction === "response" &&
					event.eventType === "complete",
			)?.at ?? null;
		await browser.pause(75);
	}
	if (firstPreviewAt === null || thumbnailCompleteAt === null)
		throw new Error(`${name}: preview or filmstrip did not complete`);
	await browser.waitUntil(
		async () => (await stripState()).sampledRatio >= 0.95,
		{
			timeout: 15_000,
			interval: 100,
			timeoutMsg: `${name}: visible filmstrip cells did not finish painting`,
		},
	);
	const startTime = await readPreviewTimecode();
	await clickPreviewPlayPause();
	const playbackTime = await waitForPreviewTimeAtLeast(
		startTime.seconds + 0.25,
	);
	await clickPreviewPlayPause();
	const beforeSeek = await samplePreview();
	await seekPreviewTimecode(`00:00:${String(seconds).padStart(2, "0")}:00`);
	await browser.waitUntil(
		async () => Math.abs((await readPreviewTimecode()).seconds - seconds) < 0.1,
		{
			timeout: 15_000,
			interval: 50,
			timeoutMsg: `${name}: preview timecode did not seek to ${seconds}s`,
		},
	);
	let seekFrameChanged = false;
	const seekStarted = Date.now();
	while (Date.now() - seekStarted < 10_000 && !seekFrameChanged) {
		seekFrameChanged = patchChanged(beforeSeek, await samplePreview());
		if (!seekFrameChanged) await browser.pause(100);
	}
	return {
		name,
		firstPreviewAt,
		firstThumbnailFrameAt,
		thumbnailCompleteAt,
		previewBeforeFirstThumbnailFrame:
			firstThumbnailFrameAt !== null && firstPreviewAt < firstThumbnailFrameAt,
		previewBeforeThumbnailComplete: firstPreviewAt < thumbnailCompleteAt,
		playbackTime,
		seek: await readPreviewTimecode(),
		seekFrameChanged,
		filmstrip: await stripState(),
		thumbnailTrace: await traceEvents(),
	};
}

describe("Issue 46 Tauri acceptance", () => {
	before(async function () {
		mkdirSync(resultsDir, { recursive: true });
		await browser.url("/projects");
		const capabilities = await probeAcceptanceCapabilities();
		writeReport("preflight", {
			platform: getTestPlatform(),
			status: capabilities.unsupported.length ? "unsupported" : "supported",
			...capabilities,
		});
		if (capabilities.unsupported.length) {
			console.log(
				`Issue 46 acceptance skipped: ${capabilities.unsupported.join("; ")}`,
			);
			this.skip();
		}
	});
	afterEach(async () => {
		await browser.execute(() =>
			(window as WorkerTraceWindow).__issue46Trace?.restore(),
		);
	});

	it("normal long video presents before filmstrip completion and visibly seeks", async function () {
		this.timeout(300_000);
		const result = await verifyPreviewFirst(NORMAL, 10, false, true);
		writeReport("normal", result);
		expect(result.previewBeforeThumbnailComplete).toBe(true);
		expect(result.previewBeforeFirstThumbnailFrame).toBe(true);
		expect(result.playbackTime.seconds).toBeGreaterThanOrEqual(0.25);
		expect(result.seekFrameChanged).toBe(true);
		expect(result.filmstrip.atlasBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
	});

	it("2:1 panorama presents before filmstrip completion and visibly seeks", async function () {
		this.timeout(300_000);
		const result = await verifyPreviewFirst(PANORAMA, 10);
		writeReport("panorama", result);
		expect(result.previewBeforeThumbnailComplete).toBe(true);
		expect(result.previewBeforeFirstThumbnailFrame).toBe(true);
		expect(result.playbackTime.seconds).toBeGreaterThanOrEqual(0.25);
		expect(result.seekFrameChanged).toBe(true);
		expect(result.filmstrip.atlasBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
	});

	it("main-thread preview presents before filmstrip completion and visibly seeks", async function () {
		this.timeout(300_000);
		const result = await verifyPreviewFirst(NORMAL, 10, true);
		writeReport("mainThread", result);
		expect(result.previewBeforeThumbnailComplete).toBe(true);
		expect(result.previewBeforeFirstThumbnailFrame).toBe(true);
		expect(result.playbackTime.seconds).toBeGreaterThanOrEqual(0.25);
		expect(result.seekFrameChanged).toBe(true);
	});

	it("uses the asset cover only at the start while the filmstrip is pending", async function () {
		this.timeout(120_000);
		await beginEditor();
		await installTrace("hold-before");
		await importMedia(NORMAL, false);
		await waitForMediaItem();
		await browser.waitUntil(
			() =>
				browser.execute(() => {
					const editor = (window as WorkerTraceWindow).__rimecutEditor;
					return Boolean(editor?.media.getAssets()[0]?.thumbnailUrl);
				}),
			{ timeout: 30_000, timeoutMsg: "The media library cover did not arrive" },
		);
		await addClipToTimeline();

		const firstCell = $('[data-testid="timeline-filmstrip-cover"]');
		await firstCell.waitForDisplayed();
		const pending = await browser.execute(() => {
			const editor = (window as WorkerTraceWindow).__rimecutEditor;
			const cover = document.querySelector<HTMLElement>(
				'[data-testid="timeline-filmstrip-cover"]',
			);
			const style = cover && getComputedStyle(cover);
			const posterUrl = editor?.media.getAssets()[0]?.thumbnailUrl;
			const nextCell = (cover?.getBoundingClientRect().right ?? 0) + 1;
			const clip = cover?.closest('[data-testid="timeline-element"]');
			return {
				reusesCover: Boolean(
					posterUrl && style?.backgroundImage.includes(posterUrl),
				),
				coversOneCell: Boolean(
					clip && nextCell < clip.getBoundingClientRect().right,
				),
			};
		});
		expect(pending).toEqual({ reusesCover: true, coversOneCell: true });
		const waiting = await stripState();
		expect(waiting.hasMutedUnderlay).toBe(true);
		expect(waiting.sampledRatio).toBe(0);
		await browser.saveScreenshot(
			join(resultsDir, "issue80-cover-first-cell.png"),
		);

		await browser.execute(() =>
			(window as WorkerTraceWindow).__issue46Trace?.resumeFilmstrip(),
		);
		await browser.waitUntil(async () => (await stripState()).sampledRatio > 0, {
			timeout: 30_000,
			timeoutMsg: "A sampled frame did not cover the asset cover",
		});

		const trimmed = await browser.executeAsync<
			{ trimStart: number } | { error: string },
			[]
		>((done) => {
			void (async () => {
				const editor = (window as WorkerTraceWindow).__rimecutEditor;
				const track = editor?.scenes.getActiveScene().tracks.main;
				const element = track?.elements.find((clip) => clip.type === "video");
				if (!editor || !track || !element) throw new Error("No clip to trim");
				await editor.timeline.splitElements({
					elements: [{ trackId: track.id, elementId: element.id }],
					splitTime: (element.startTime + 120_000) as typeof element.startTime,
					retainSide: "right",
				});
				const result = editor.scenes.getActiveScene().tracks.main.elements[0];
				if (result?.type !== "video") throw new Error("No trimmed clip");
				done({ trimStart: result.trimStart });
			})().catch((error: unknown) => done({ error: String(error) }));
		});
		if ("error" in trimmed) throw new Error(trimmed.error);
		expect(trimmed.trimStart).toBeGreaterThan(0);
		await firstCell.waitForExist({ reverse: true });
	});

	it("cancels an active filmstrip job when its clip is removed", async function () {
		this.timeout(300_000);
		await beginEditor({ cancelAfterFirstFrame: true });
		await importMedia(PANORAMA, false);
		await waitForMediaItem();
		await browser.execute(() => {
			const button = document.querySelector<HTMLButtonElement>(
				'[data-testid="add-to-timeline"]',
			);
			if (!button) throw new Error("add-to-timeline button not found");
			button.click();
		});
		let stripJob: string | undefined;
		await browser.waitUntil(
			async () => {
				const events = await traceEvents();
				const failure = events.find(
					(event) => event.method === "clipDeleteFailed",
				);
				if (failure) throw new Error(failure.eventType);
				stripJob = events.find(
					(event) =>
						event.method === "thumbnailNext" &&
						event.eventType === "frame" &&
						(event.frameCount ?? 0) > 1,
				)?.jobId;
				return (
					stripJob !== undefined &&
					events.some(
						(event) =>
							event.method === "thumbnailCancel" &&
							event.direction === "request" &&
							event.jobId === stripJob,
					)
				);
			},
			{
				timeout: 30_000,
				interval: 50,
				timeoutMsg:
					"Removing the clip after its first thumbnail did not cancel the active stream",
			},
		);
		await browser.waitUntil(
			async () => (await $$('[data-testid="timeline-element"]')).length === 0,
			{
				timeout: 15_000,
				interval: 50,
				timeoutMsg: "timeline clip remained after deletion",
			},
		);
		const events = await traceEvents();
		const cancel = events.find(
			(event) =>
				event.method === "thumbnailCancel" &&
				event.direction === "request" &&
				event.jobId === stripJob,
		);
		const complete = events.find(
			(event) =>
				event.method === "thumbnailNext" &&
				event.direction === "response" &&
				event.eventType === "complete" &&
				event.jobId === stripJob,
		);
		if (!cancel)
			throw new Error("thumbnail cancellation request was not recorded");
		expect(complete === undefined || cancel.at < complete.at).toBe(true);
		writeReport("cancellation", {
			jobId: stripJob,
			cancelAt: cancel.at,
			completeAt: complete?.at ?? null,
		});
	});
});
