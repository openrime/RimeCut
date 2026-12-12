export interface PreviewPixelReadback {
	pixel: number[];
	canvas: { width: number; height: number };
}

export interface PreviewTimecode {
	text: string;
	seconds: number;
}

const PREVIEW_PANEL_SELECTOR = ".panel";
const TIME_EPSILON_SECONDS = 1 / 30;

/**
 * Reads the actual preview output through a canvas drawImage readback. The
 * preview surface may be WebGPU-composited, so inspecting canvas existence or
 * its direct 2D context would not prove that decoded pixels were presented.
 */
export async function readPreviewCenterPixel(): Promise<PreviewPixelReadback> {
	return browser.execute(() => {
		const panel =
			Array.from(document.querySelectorAll<HTMLElement>(".panel")).find(
				(node) => node.querySelector('[data-testid="preview-play-pause"]'),
			) ?? null;
		if (!panel) throw new Error("preview panel was not found");

		const canvases = Array.from(panel.querySelectorAll("canvas"));
		if (canvases.length === 0)
			throw new Error("preview panel has no output canvas");

		const failures: string[] = [];
		for (const canvas of canvases) {
			if (canvas.width === 0 || canvas.height === 0) continue;
			try {
				const readback = document.createElement("canvas");
				readback.width = canvas.width;
				readback.height = canvas.height;
				const context = readback.getContext("2d", { willReadFrequently: true });
				if (!context) throw new Error("2D readback context is unavailable");
				context.drawImage(canvas, 0, 0);
				const x = Math.floor(readback.width / 2);
				const y = Math.floor(readback.height / 2);
				return {
					pixel: Array.from(context.getImageData(x, y, 1, 1).data),
					canvas: { width: canvas.width, height: canvas.height },
				};
			} catch (error) {
				failures.push(error instanceof Error ? error.message : String(error));
			}
		}
		throw new Error(
			`preview canvas drawImage readback failed: ${failures.join("; ") || "no sized canvas"}`,
		);
	});
}
/**
 * Sample actual GPU-composited preview pixels from the browser screenshot, or
 * from a supplied real screen capture of the same viewport (base64 PNG).
 */
export async function readPreviewScreenshotCenterPixel(
	screenshot?: string,
): Promise<PreviewPixelReadback> {
	const geometry = await browser.execute(() => {
		const panel = Array.from(
			document.querySelectorAll<HTMLElement>(".panel"),
		).find((node) => node.querySelector('[data-testid="preview-play-pause"]'));
		const canvas = panel?.querySelector<HTMLCanvasElement>("canvas");
		if (!canvas) throw new Error("preview output canvas was not found");
		const bounds = canvas.getBoundingClientRect();
		return {
			x: bounds.x,
			y: bounds.y,
			width: bounds.width,
			height: bounds.height,
			viewportWidth: window.innerWidth,
			viewportHeight: window.innerHeight,
			canvasWidth: canvas.width,
			canvasHeight: canvas.height,
		};
	});
	const png = screenshot ?? (await browser.takeScreenshot());
	return browser.executeAsync(
		(
			base64: string,
			box: typeof geometry,
			done: (result: PreviewPixelReadback) => void,
		) => {
			const image = new Image();
			image.onerror = () =>
				done({ pixel: [], canvas: { width: 0, height: 0 } });
			image.onload = () => {
				const readback = document.createElement("canvas");
				readback.width = image.naturalWidth;
				readback.height = image.naturalHeight;
				const context = readback.getContext("2d", { willReadFrequently: true });
				if (!context)
					return done({ pixel: [], canvas: { width: 0, height: 0 } });
				context.drawImage(image, 0, 0);
				const x = Math.floor(
					((box.x + box.width / 2) * image.naturalWidth) / box.viewportWidth,
				);
				const y = Math.floor(
					((box.y + box.height / 2) * image.naturalHeight) / box.viewportHeight,
				);
				done({
					pixel: Array.from(context.getImageData(x, y, 1, 1).data),
					canvas: { width: box.canvasWidth, height: box.canvasHeight },
				});
			};
			image.src = `data:image/png;base64,${base64}`;
		},
		png,
		geometry,
	);
}

export async function waitForPreviewScreenshotColor(
	expected: readonly [number, number, number],
	label: string,
): Promise<PreviewPixelReadback> {
	let last: PreviewPixelReadback | undefined;
	await browser.waitUntil(
		async () => {
			last = await readPreviewScreenshotCenterPixel();
			return isRgbWithinTolerance(last.pixel, expected);
		},
		{
			timeout: 30_000,
			interval: 100,
			timeoutMsg: `visible preview did not show ${label} within RGB tolerance 32; last readback was ${JSON.stringify(last)}`,
		},
	);
	if (!last) throw new Error(`preview never produced a readback for ${label}`);
	return last;
}

export function isRgbWithinTolerance(
	pixel: number[],
	expected: readonly [number, number, number],
	tolerance = 32,
): boolean {
	return (
		pixel.length === 4 &&
		pixel[3] > 0 &&
		expected.every(
			(channel, index) => Math.abs(pixel[index] - channel) <= tolerance,
		)
	);
}

export async function waitForPreviewColor(
	expected: readonly [number, number, number],
	label: string,
): Promise<PreviewPixelReadback> {
	let last: PreviewPixelReadback | undefined;
	await browser.waitUntil(
		async () => {
			last = await readPreviewCenterPixel();
			return isRgbWithinTolerance(last.pixel, expected);
		},
		{
			timeout: 30_000,
			interval: 100,
			timeoutMsg: `preview did not show ${label} within RGB tolerance 32; last readback was ${JSON.stringify(last)}`,
		},
	);
	if (!last) throw new Error(`preview never produced a readback for ${label}`);
	return last;
}

export async function readPreviewTimecode(): Promise<PreviewTimecode> {
	return browser.execute(() => {
		const panel =
			Array.from(document.querySelectorAll<HTMLElement>(".panel")).find(
				(node) => node.querySelector('[data-testid="preview-play-pause"]'),
			) ?? null;
		const text = panel
			?.querySelector<HTMLElement>('[title="Click to edit time"]')
			?.textContent?.trim();
		const match = text?.match(/^(\d{2}):(\d{2}):(\d{2}):(\d{2})$/);
		if (!text || !match)
			throw new Error(`preview timecode is unavailable: ${text ?? "none"}`);
		const [, hours, minutes, seconds, frames] = match;
		return {
			text,
			seconds:
				Number(hours) * 3600 +
				Number(minutes) * 60 +
				Number(seconds) +
				Number(frames) / 30,
		};
	});
}

export async function seekPreviewTimecode(timecode: string): Promise<void> {
	const panel = await $(
		`${PREVIEW_PANEL_SELECTOR}:has([data-testid="preview-play-pause"])`,
	);
	const display = await panel.$('[title="Click to edit time"]');
	await display.waitForClickable({ timeout: 15_000 });
	await display.click();

	const input = await panel.$('input[placeholder*=":"]');
	await input.waitForDisplayed({ timeout: 15_000 });
	await input.clearValue();
	await input.setValue(timecode);
	const entered = await input.getValue();
	if (entered !== timecode) {
		throw new Error(
			`timecode input rejected ${timecode}; value was ${entered}`,
		);
	}
	await browser.keys("Enter");
	await panel
		.$('[title="Click to edit time"]')
		.waitForExist({ timeout: 15_000 });
}

export async function waitForPreviewTimeAtLeast(
	seconds: number,
): Promise<PreviewTimecode> {
	let last: PreviewTimecode | undefined;
	await browser.waitUntil(
		async () => {
			last = await readPreviewTimecode();
			return last.seconds >= seconds;
		},
		{
			timeout: 15_000,
			interval: 50,
			timeoutMsg: `preview time did not reach ${seconds}s; last visible time was ${last?.text ?? "none"}`,
		},
	);
	if (!last) throw new Error("preview timecode did not become readable");
	return last;
}

export async function waitForPreviewTimeNear(
	seconds: number,
): Promise<PreviewTimecode> {
	let last: PreviewTimecode | undefined;
	await browser.waitUntil(
		async () => {
			last = await readPreviewTimecode();
			return Math.abs(last.seconds - seconds) <= TIME_EPSILON_SECONDS;
		},
		{
			timeout: 15_000,
			interval: 50,
			timeoutMsg: `preview time did not settle near ${seconds}s; last visible time was ${last?.text ?? "none"}`,
		},
	);
	if (!last) throw new Error("preview timecode did not become readable");
	return last;
}

export async function clickPreviewPlayPause(): Promise<void> {
	const button = await $(
		`${PREVIEW_PANEL_SELECTOR}:has([data-testid="preview-play-pause"]) [data-testid="preview-play-pause"]`,
	);
	await button.waitForClickable({ timeout: 15_000 });
	await button.click();
}
