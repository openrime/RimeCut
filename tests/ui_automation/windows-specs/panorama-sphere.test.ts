import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { EditorCore } from "../../../apps/web/src/core";
import {
	clearAppState,
	clickTestId,
	createProjectAndOpenEditor,
	importMedia,
	waitForMediaItem,
} from "../helpers/editor";

const fixtures = resolve(
	process.env.RIMECUT_E2E_RESULTS ?? "./e2e-results",
	"panorama-fixtures",
);
const sphereButton = '[data-testid="preview-panorama-sphere"]';
const sphereOverlay = '[data-testid="panorama-sphere-overlay"]';
const scopeButton = '[data-testid="preview-scope-monitor"]';
const fixture = "preview-2to1.mp4";
const taggedFixture = "preview-erp.mp4";

async function createFixtures() {
	await mkdir(fixtures, { recursive: true });
	const flat = resolve(fixtures, fixture);
	execFileSync(
		process.env.FFMPEG_PATH ?? "ffmpeg",
		[
			"-v",
			"error",
			"-y",
			"-f",
			"lavfi",
			"-i",
			"testsrc2=s=640x320:r=30:d=6",
			"-an",
			"-c:v",
			"libx264",
			"-preset",
			"ultrafast",
			"-pix_fmt",
			"yuv420p",
			flat,
		],
		{ windowsHide: true },
	);
	const movie = await readFile(flat);
	let parentStart = 0;
	let parentEnd = movie.length;
	const ancestors = [];
	for (const [type, header] of [
		["moov", 8],
		["trak", 8],
		["mdia", 8],
		["minf", 8],
		["stbl", 8],
		["stsd", 16],
		["avc1", 86],
	] as const) {
		let offset = parentStart;
		while (offset + 8 <= parentEnd) {
			const size = movie.readUInt32BE(offset);
			if (size < 8 || offset + size > parentEnd) {
				throw new Error(`Invalid MP4 box while finding ${type}`);
			}
			if (movie.toString("ascii", offset + 4, offset + 8) === type) break;
			offset += size;
		}
		if (offset + header > parentEnd) throw new Error(`Missing MP4 box ${type}`);
		const size = movie.readUInt32BE(offset);
		ancestors.push({ offset, size });
		parentStart = offset + header;
		parentEnd = offset + size;
	}
	// FFmpeg puts moov after mdat by default. Inserting there preserves chunk offsets.
	const moov = ancestors[0];
	if (moov.offset + moov.size !== movie.length) {
		throw new Error("Expected FFmpeg fixture to end with moov");
	}
	const box = (type: string, payload: Buffer) => {
		const header = Buffer.alloc(8);
		header.writeUInt32BE(payload.length + 8, 0);
		header.write(type, 4, "ascii");
		return Buffer.concat([header, payload]);
	};
	const projection = box(
		"sv3d",
		Buffer.concat([
			box(
				"svhd",
				Buffer.concat([Buffer.alloc(4), Buffer.from("RimeCut E2E\0")]),
			),
			box(
				"proj",
				Buffer.concat([
					box("prhd", Buffer.alloc(16)),
					box("equi", Buffer.alloc(20)),
				]),
			),
		]),
	);
	for (const { offset, size } of ancestors) {
		movie.writeUInt32BE(size + projection.length, offset);
	}
	await writeFile(
		resolve(fixtures, taggedFixture),
		Buffer.concat([
			movie.subarray(0, parentEnd),
			projection,
			movie.subarray(parentEnd),
		]),
	);
}

async function openClip(name: string) {
	await clearAppState();
	await createProjectAndOpenEditor();
	await $('[data-testid="media-import-input"]').waitForExist({
		timeout: 45_000,
	});
	const previous = process.env.RIMECUT_E2E_FIXTURES;
	process.env.RIMECUT_E2E_FIXTURES = fixtures;
	try {
		await importMedia(name, false);
	} finally {
		if (previous === undefined) delete process.env.RIMECUT_E2E_FIXTURES;
		else process.env.RIMECUT_E2E_FIXTURES = previous;
	}
	await waitForMediaItem();
	await clickTestId("add-to-timeline");
	await $('[data-testid="timeline-element"]').waitForExist();
}

async function samplePreview() {
	return browser.execute((overlaySelector) => {
		const panel = document
			.querySelector('[data-testid="preview-play-pause"]')
			?.closest(".panel");
		const main = panel?.querySelector<HTMLCanvasElement>("canvas");
		const ball = document.querySelector<HTMLCanvasElement>(
			`${overlaySelector} canvas`,
		);
		const scope = window as Window & {
			__e2eScopeCanvas?: HTMLCanvasElement;
			__rimecutEditor?: EditorCore;
		};
		const editor = scope.__rimecutEditor;
		const clip = editor?.scenes.getActiveSceneOrNull()?.tracks.main.elements[0];
		const pose =
			editor && clip?.type === "video"
				? {
						pan: clip.params["panorama.pan"] ?? 0,
						tilt: clip.params["panorama.tilt"] ?? 0,
						roll: clip.params["panorama.roll"] ?? 0,
						preview:
							editor.timeline.getPanoramaPreviewOverride({
								elementId: clip.id,
							}) !== null,
					}
				: null;
		const mainProbe = document.createElement("canvas");
		mainProbe.width = 24;
		mainProbe.height = 16;
		const context = mainProbe.getContext("2d");
		const signal = (data: Uint8ClampedArray) => {
			let hash = 0;
			let colors = 0;
			for (let i = 0; i < data.length; i += 4) {
				const rgb = data[i] + data[i + 1] + data[i + 2];
				if (rgb > 36) colors++;
				hash = Math.imul(hash, 31) + rgb;
			}
			return colors > 10 ? hash : null;
		};
		if (main?.width && context) context.drawImage(main, 0, 0, 24, 16);
		const ballContext = ball?.getContext("2d");
		const visibleBall =
			ball &&
			ballContext &&
			ball.width > 0 &&
			getComputedStyle(ball).opacity !== "0" &&
			ballContext.getImageData(
				Math.floor(ball.width / 2),
				Math.floor(ball.height / 2),
				1,
				1,
			).data[3] > 200;
		const scopes = Array.from(
			panel?.querySelectorAll<HTMLCanvasElement>(
				'canvas[aria-label$=" scope"]',
			) ?? [],
		).map((canvas) => {
			const pixels = canvas
				.getContext("2d")
				?.getImageData(0, 0, canvas.width, canvas.height);
			return pixels ? signal(pixels.data) : null;
		});
		return {
			main:
				main && getComputedStyle(main).opacity !== "0"
					? signal(
							context?.getImageData(0, 0, 24, 16).data ??
								new Uint8ClampedArray(),
						)
					: null,
			sameCanvas: main === scope.__e2eScopeCanvas,
			hasEditor: Boolean(editor),
			pose,
			alpha: visibleBall ? ballContext.getImageData(0, 0, 1, 1).data[3] : null,
			scopes,
			time: panel?.querySelector('button[title="Click to edit time"]')
				?.textContent,
		};
	}, sphereOverlay);
}

async function waitForPreview(
	check: (value: Awaited<ReturnType<typeof samplePreview>>) => boolean,
	timeoutMsg: string,
) {
	let last: Awaited<ReturnType<typeof samplePreview>> | undefined;
	try {
		return await browser.waitUntil(
			async () => {
				last = await samplePreview();
				return check(last) ? last : false;
			},
			{ timeout: 15_000, interval: 120, timeoutMsg },
		);
	} catch (error) {
		throw new Error(`${timeoutMsg}. Last preview: ${JSON.stringify(last)}`, {
			cause: error,
		});
	}
}

const scopesReady = (sample: Awaited<ReturnType<typeof samplePreview>>) =>
	sample.scopes.length === 3 && sample.scopes.every((value) => value !== null);

async function dragControl(selector: string, dx: number, dy: number) {
	await browser.execute(
		(selector, dx, dy) => {
			const control = document.querySelector<HTMLElement>(selector);
			if (!control) throw new Error("Drag control is missing");
			const rect = control.getBoundingClientRect();
			const x = rect.left + rect.width / 2;
			const y = rect.top + rect.height / 2;
			// Tauri WebDriver emits MouseEvents. Model capture only for this synthetic pointer.
			let captured = false;
			control.setPointerCapture = () => {
				captured = true;
			};
			control.hasPointerCapture = () => captured;
			control.releasePointerCapture = () => {
				captured = false;
			};
			const dispatch = (type: string, dx: number, dy: number) =>
				control.dispatchEvent(
					new PointerEvent(type, {
						bubbles: true,
						cancelable: true,
						pointerId: 21,
						pointerType: "mouse",
						isPrimary: true,
						button: 0,
						buttons: type === "pointerup" ? 0 : 1,
						clientX: x + dx,
						clientY: y + dy,
					}),
				);
			try {
				dispatch("pointerdown", 0, 0);
				dispatch("pointermove", dx, dy);
				dispatch("pointerup", dx, dy);
				dispatch("lostpointercapture", dx, dy);
			} finally {
				Reflect.deleteProperty(control, "setPointerCapture");
				Reflect.deleteProperty(control, "hasPointerCapture");
				Reflect.deleteProperty(control, "releasePointerCapture");
			}
		},
		selector,
		dx,
		dy,
	);
}

describe("Panorama sphere and scopes", () => {
	before(createFixtures);

	it("opens on a paused ERP, controls the preview and keeps scopes live", async () => {
		await openClip(taggedFixture);
		await waitForPreview(
			(sample) => sample.main !== null && sample.time === "00:00:00:00",
			"ERP first frame was not presented",
		);
		await browser.waitUntil(() => $(sphereButton).isEnabled(), {
			timeout: 15_000,
		});
		await $(sphereButton).click();
		const opened = await waitForPreview(
			(sample) =>
				sample.alpha === 0 && (!sample.hasEditor || sample.pose !== null),
			"Sphere needs visible pixels and transparent corners",
		);
		const popup = $(sphereOverlay);
		const initialLocation = await popup.getLocation();
		await dragControl('[data-testid="panorama-sphere-move"]', -48, 22);
		await browser.waitUntil(
			async () => (await popup.getLocation()).x < initialLocation.x - 20,
		);
		const moved = await samplePreview();
		expect(moved.main).toBe(opened.main);
		expect(moved.pose).toEqual(opened.pose);
		const resizeSelector = '[data-testid="panorama-sphere-resize"]';
		const resize = $(resizeSelector);
		const initialSize = Number(await resize.getAttribute("aria-valuenow"));
		const maxSize = Number(await resize.getAttribute("aria-valuemax"));
		await dragControl(resizeSelector, initialSize < maxSize ? -24 : 24, 0);
		await browser.waitUntil(
			async () =>
				Number(await resize.getAttribute("aria-valuenow")) !== initialSize,
		);
		await dragControl(`${sphereOverlay} canvas`, 22, -6);
		await waitForPreview(
			(sample) =>
				sample.main !== null &&
				sample.main !== opened.main &&
				sample.time === opened.time &&
				(!sample.hasEditor ||
					(sample.pose !== null &&
						!sample.pose.preview &&
						sample.pose.pan !== opened.pose?.pan)),
			"Sphere drag did not commit and render the new ERP view",
		);

		await $('[data-testid="panorama-sphere-reset"]').click();
		await waitForPreview(
			(sample) =>
				sample.main !== null &&
				sample.main === opened.main &&
				sample.time === opened.time &&
				(!sample.hasEditor ||
					(sample.pose !== null &&
						!sample.pose.preview &&
						sample.pose.pan === opened.pose?.pan &&
						sample.pose.tilt === opened.pose?.tilt &&
						sample.pose.roll === opened.pose?.roll)),
			"Reset did not restore the original view",
		);
		await browser.execute(() => {
			const windowWithCanvas = window as Window & {
				__e2eScopeCanvas?: HTMLCanvasElement;
			};
			windowWithCanvas.__e2eScopeCanvas =
				document
					.querySelector('[data-testid="preview-play-pause"]')
					?.closest(".panel")
					?.querySelector("canvas") ?? undefined;
		});
		await clickTestId("preview-play-pause");
		await waitForPreview(
			(sample) => sample.time !== opened.time,
			"ERP playback did not start",
		);
		await $(scopeButton).click();
		const first = await waitForPreview(
			(sample) =>
				sample.time !== opened.time &&
				sample.sameCanvas &&
				sample.main !== null &&
				scopesReady(sample),
			"Three scopes did not sample the playing preview",
		);
		await waitForPreview(
			(sample) =>
				sample.time !== opened.time &&
				sample.sameCanvas &&
				sample.main !== null &&
				sample.main !== first.main &&
				sample.time !== first.time &&
				scopesReady(sample) &&
				sample.scopes.some((value, index) => value !== first.scopes[index]),
			"Preview and scopes did not advance together",
		);
		await $(scopeButton).click();
		await waitForPreview(
			(sample) =>
				sample.sameCanvas && sample.scopes.length === 0 && sample.alpha === 0,
			"Closing scopes replaced the preview or closed the sphere",
		);
		await $('[data-testid="panorama-sphere-close"]').click();
		await $(sphereOverlay).waitForExist({ reverse: true });
		expect(await $(sphereButton).getAttribute("aria-pressed")).toBe("false");
	});

	it("keeps the sphere disabled for an untagged 2:1 MP4", async () => {
		await openClip(fixture);
		await waitForPreview(
			(sample) => sample.main !== null,
			"Untagged 2:1 fixture did not render",
		);
		expect(await $(sphereButton).isEnabled()).toBe(false);
		expect(await $(sphereOverlay).isExisting()).toBe(false);
	});
});
