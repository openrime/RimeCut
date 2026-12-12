import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { EditorCore } from "../../../apps/web/src/core";
import {
	addClipToTimeline,
	clearAppState,
	clickTimelineClip,
	importMedia,
	openNewProject,
	waitForMediaItem,
} from "../helpers/editor";

const resultsDirectory = resolve(
	process.env.RIMECUT_E2E_RESULTS || "./e2e-results",
);

interface TrackingMarkerState {
	readonly markerId: string | null;
	readonly observationCount: number;
	readonly latestFrame: number;
	readonly latestX: number;
	readonly latestY: number;
}

async function readMarkerState(): Promise<TrackingMarkerState> {
	return browser.execute(() => {
		const marker = document.querySelector<SVGGElement>(
			'[data-testid="tracking-marker"]',
		);
		const overlay = document.querySelector<HTMLElement>(
			'[data-testid="tracking-overlay"]',
		);
		if (!overlay) throw new Error("tracking overlay artifact is missing");
		return {
			markerId: marker?.dataset.markerId ?? null,
			observationCount: Number(overlay.dataset.trackingObservationCount || 0),
			latestFrame: Number(overlay.dataset.trackingObservationFrame || -1),
			latestX: Number(overlay.dataset.trackingObservationX || Number.NaN),
			latestY: Number(overlay.dataset.trackingObservationY || Number.NaN),
		};
	});
}

interface TrackingRegionState {
	readonly observationCount: number;
	readonly resultCount: number;
	readonly latestFrame: number;
}

async function readRegionState(): Promise<TrackingRegionState> {
	return browser.execute(() => {
		const region = document.querySelector<SVGGElement>(
			'[data-testid="tracking-region"]',
		);
		const overlay = document.querySelector<HTMLElement>(
			'[data-testid="tracking-overlay"]',
		);
		if (!region || !overlay)
			throw new Error("tracking region artifact is missing");
		return {
			observationCount: Number(overlay.dataset.trackingObservationCount || 0),
			resultCount: Number(region.dataset.resultCount || 0),
			latestFrame: Number(region.dataset.latestFrame || -1),
		};
	});
}

async function createTrackingMarker(): Promise<void> {
	const pointer = await browser.execute(() => {
		const overlay = document.querySelector<HTMLElement>(
			'[data-testid="tracking-overlay"]',
		);
		if (!overlay) throw new Error("tracking overlay disappeared");
		const rect = overlay.getBoundingClientRect();
		return {
			x: rect.left + rect.width * 0.25,
			y: rect.top + rect.height * 0.25,
		};
	});
	await browser.execute(({ x, y }: { x: number; y: number }) => {
		const overlay = document.querySelector<HTMLElement>(
			'[data-testid="tracking-overlay"]',
		);
		if (!overlay) throw new Error("tracking overlay disappeared");
		overlay.dispatchEvent(
			new PointerEvent("pointerdown", {
				bubbles: true,
				cancelable: true,
				button: 0,
				buttons: 1,
				clientX: x,
				clientY: y,
				isPrimary: true,
				pointerId: 1,
				pointerType: "mouse",
			}),
		);
	}, pointer);
	await browser.execute(({ x, y }: { x: number; y: number }) => {
		const overlay = document.querySelector<HTMLElement>(
			'[data-testid="tracking-overlay"]',
		);
		if (!overlay) throw new Error("tracking overlay disappeared");
		overlay.dispatchEvent(
			new PointerEvent("pointerup", {
				bubbles: true,
				cancelable: true,
				button: 0,
				clientX: x,
				clientY: y,
				isPrimary: true,
				pointerId: 1,
				pointerType: "mouse",
			}),
		);
	}, pointer);
	await $('[data-testid="tracking-marker"]').waitForExist({ timeout: 10000 });
}

async function selectYoloTracking(): Promise<void> {
	const trigger = await $('[data-testid="tracking-model-select"]');
	await trigger.waitForClickable({
		timeout: 10000,
		timeoutMsg: "tracking model selector missing",
	});
	await trigger.click();
	const option = await $('[data-testid="tracking-model-option-yolov8n-track"]');
	await option.waitForClickable({
		timeout: 5000,
		timeoutMsg: "YOLO tracking option missing",
	});
	await option.click();
}

async function createTrackingRegion(): Promise<void> {
	const bounds = await browser.execute(() => {
		const overlay = document.querySelector<HTMLElement>(
			'[data-testid="tracking-overlay"]',
		);
		const preview = document.querySelector<HTMLElement>(
			'[aria-label="Preview canvas"]',
		);
		if (!overlay || !preview) throw new Error("tracking preview disappeared");
		const rect = preview.getBoundingClientRect();
		return {
			startX: rect.left + rect.width * 0.45,
			startY: rect.top + rect.height * 0.3,
			endX: rect.left + rect.width * 0.62,
			endY: rect.top + rect.height * 0.75,
		};
	});
	const dispatch = async (
		eventType: "pointerdown" | "pointermove" | "pointerup",
		x: number,
		y: number,
	) => {
		await browser.execute(
			({ type, clientX, clientY }) => {
				const overlay = document.querySelector<HTMLElement>(
					'[data-testid="tracking-overlay"]',
				);
				if (!overlay) throw new Error("tracking overlay disappeared");
				if (type === "pointerdown") {
					overlay.setPointerCapture = () => {};
					overlay.hasPointerCapture = () => false;
					overlay.releasePointerCapture = () => {};
				}
				overlay.dispatchEvent(
					new PointerEvent(type, {
						bubbles: true,
						composed: true,
						clientX,
						clientY,
						pointerId: 1,
						pointerType: "mouse",
						isPrimary: true,
						button: 0,
						buttons: type === "pointerup" ? 0 : 1,
					}),
				);
			},
			{ type: eventType, clientX: x, clientY: y },
		);
	};
	await dispatch("pointerdown", bounds.startX, bounds.startY);
	await browser.pause(100);
	await dispatch("pointermove", bounds.endX, bounds.endY);
	await browser.pause(100);
	await dispatch("pointerup", bounds.endX, bounds.endY);
	await $('[data-testid="tracking-region"]').waitForExist({ timeout: 10000 });
}

describe("Actual media tracking playback", () => {
	before(async function (this: Mocha.Context) {
		if (!process.env.RIMECUT_EXTERNAL_FIXTURE_ROOT) {
			// Canonical fixtures are external media that never enters the
			// repository; hosts without the fixture root skip this suite
			// instead of failing the pipeline.
			this.skip();
		}
		await clearAppState();
		await openNewProject();
		await importMedia("hero8.mp4");
		await waitForMediaItem();
		await addClipToTimeline();
		await clickTimelineClip();
		await $('[data-testid="properties-tab-tracking"]').click();
	});

	it("tracks an LK marker across playback, seek, and replay", async () => {
		await browser.waitUntil(
			async () => await $('[data-testid="tracking-overlay"]').isExisting(),
			{ timeout: 10000, timeoutMsg: "tracking overlay did not mount" },
		);
		const playhead = await $('[role="slider"][aria-label="Timeline playhead"]');
		await playhead.click();
		await browser.keys(["Home"]);
		await browser.waitUntil(
			async () =>
				(await browser.execute(
					() =>
						document
							.querySelector<HTMLElement>(
								'[role="slider"][aria-label="Timeline playhead"]',
							)
							?.getAttribute("aria-valuenow") ?? "-1",
				)) === "0",
			{ timeout: 5000, timeoutMsg: "playhead did not reset to timeline start" },
		);
		await createTrackingMarker();
		await browser.keys(["Space"]);
		await browser.waitUntil(
			async () => (await readMarkerState()).observationCount > 0,
			{
				timeout: 15000,
				timeoutMsg: "LK tracker did not produce a first observation",
			},
		);
		await browser.keys(["Space"]);
		const first = await readMarkerState();
		await playhead.click();
		await browser.keys(["Home"]);
		if (!(await $('[data-testid="tracking-marker"]').isExisting())) {
			await createTrackingMarker();
		}
		await browser.waitUntil(
			async () =>
				Number(
					await browser.execute(
						() =>
							document.querySelector<HTMLElement>(
								'[data-testid="tracking-overlay"]',
							)?.dataset.trackersReady ?? "0",
					),
				) >= 2,
			{
				timeout: 15000,
				timeoutMsg: "LK tracker did not prewarm for replay",
			},
		);
		await browser.keys(["Space"]);
		await browser.waitUntil(
			async () =>
				(await readMarkerState()).observationCount > first.observationCount,
			{
				timeout: 15000,
				timeoutMsg: "LK tracker did not advance after seek replay",
			},
		);
		await browser.keys(["Space"]);
		const second = await readMarkerState();
		mkdirSync(resultsDirectory, { recursive: true });
		await browser.saveScreenshot(
			join(resultsDirectory, "tracking-playback-seek-replay.png"),
		);
		writeFileSync(
			join(resultsDirectory, "tracking-playback-seek-replay-state.json"),
			`${JSON.stringify({ first, second }, null, 2)}\n`,
		);
		expect(first.observationCount).toBeGreaterThan(0);
		expect(second.observationCount).toBeGreaterThan(first.observationCount);
		expect(second.latestFrame).toBeGreaterThanOrEqual(first.latestFrame);
		expect(Number.isFinite(second.latestX)).toBe(true);
		expect(Number.isFinite(second.latestY)).toBe(true);
	});

	it("renders YOLO bbox-only updates on the Tauri tracking overlay", async () => {
		const playhead = await $('[role="slider"][aria-label="Timeline playhead"]');
		await playhead.click();
		await browser.keys(["Home"]);
		await selectYoloTracking();
		await browser.waitUntil(
			async () =>
				(await $('[data-testid="tracking-model-select"]').getAttribute(
					"data-tracking-model",
				)) === "yolov8n-track",
			{ timeout: 5000, timeoutMsg: "YOLO tracking model was not selected" },
		);
		await createTrackingRegion();
		await browser.keys(["Space"]);
		await browser.waitUntil(
			async () => (await readRegionState()).resultCount === 1,
			{
				timeout: 30000,
				timeoutMsg: "YOLO tracker did not publish a live ROI bbox",
			},
		);
		const first = await readRegionState();
		await browser.waitUntil(
			async () =>
				(await readRegionState()).observationCount >=
				first.observationCount + 3,
			{
				timeout: 30000,
				timeoutMsg: "YOLO tracker did not continue publishing ROI updates",
			},
		);
		await browser.keys(["Space"]);
		const later = await readRegionState();
		expect(later.observationCount).toBeGreaterThan(first.observationCount);
		expect(later.latestFrame).toBeGreaterThan(first.latestFrame);
		expect(later.resultCount).toBe(1);
	});

	it("restores saved YOLO selection and resumes ROI updates after reopening", async () => {
		const saved = await browser.executeAsync(
			(done: (result: string) => void) => {
				const editor = (
					window as typeof window & { __rimecutEditor?: EditorCore }
				).__rimecutEditor;
				if (!editor) return done("Editor unavailable");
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
		await clickTimelineClip();
		const trackingTab = await $('[data-testid="properties-tab-tracking"]');
		await trackingTab.click();
		await browser.waitUntil(
			async () =>
				(await $('[data-testid="tracking-model-select"]').getAttribute(
					"data-tracking-model",
				)) === "yolov8n-track",
			{ timeout: 30000, timeoutMsg: "Saved YOLO model was not restored" },
		);
		await browser.keys(["Space"]);
		try {
			await browser.waitUntil(
				async () => (await readRegionState()).resultCount === 1,
				{
					timeout: 30000,
					timeoutMsg: "Reopened YOLO session did not resume ROI inference",
				},
			);
			const first = await readRegionState();
			await browser.waitUntil(
				async () =>
					(await readRegionState()).observationCount > first.observationCount,
				{
					timeout: 30000,
					timeoutMsg: "Reopened YOLO session stopped producing observations",
				},
			);
		} finally {
			await browser.keys(["Space"]);
		}
	});
});
