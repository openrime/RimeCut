import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type PreviewPixelReadback,
	isRgbWithinTolerance,
	readPreviewScreenshotCenterPixel,
} from "./windows-preview";

const SWIFT_HELPER = fileURLToPath(
	new URL("./mac-window-capture.swift", import.meta.url),
);
const CAPTURE_PATH = join(tmpdir(), "rimecut-e2e-window.png");

interface WindowBounds {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** Resolves the on-screen RimeCut window origin through CGWindowList. */
function rimeCutWindow(): WindowBounds {
	try {
		const value: unknown = JSON.parse(
			execFileSync("/usr/bin/swift", [SWIFT_HELPER], { encoding: "utf8" }),
		);
		if (
			typeof value !== "object" ||
			value === null ||
			!("x" in value) ||
			typeof value.x !== "number" ||
			!Number.isFinite(value.x) ||
			!("y" in value) ||
			typeof value.y !== "number" ||
			!Number.isFinite(value.y) ||
			!("width" in value) ||
			typeof value.width !== "number" ||
			value.width <= 0 ||
			!("height" in value) ||
			typeof value.height !== "number" ||
			value.height <= 0
		)
			throw new Error("invalid RimeCut window bounds");
		return { x: value.x, y: value.y, width: value.width, height: value.height };
	} catch (error) {
		throw new Error(
			`RimeCut window lookup failed (${String(error)}); on-screen capture requires Screen Recording permission`,
		);
	}
}

/**
 * Captures real screen pixels for the WebView viewport, not the unreadable
 * WKWebView/WebGPU snapshot. Requires Screen Recording permission on the host.
 */
export async function captureMacWindowViewport(): Promise<string> {
	const viewport = await browser.execute(() => ({
		width: window.innerWidth,
		height: window.innerHeight,
	}));
	const window = rimeCutWindow();
	const region = [
		Math.round(window.x + (window.width - viewport.width) / 2),
		Math.round(window.y + window.height - viewport.height),
		Math.round(viewport.width),
		Math.round(viewport.height),
	].join(",");
	const result = spawnSync(
		"/usr/sbin/screencapture",
		["-x", "-R", region, CAPTURE_PATH],
		{ encoding: "utf8" },
	);
	if (result.status !== 0) {
		throw new Error(
			`screencapture -R ${region} failed with status ${result.status}: ${result.stderr?.trim() || "no stderr"}; grant Screen Recording permission to the CI runner's host process`,
		);
	}
	const png = readFileSync(CAPTURE_PATH);
	if (png.toString("ascii", 1, 4) !== "PNG")
		throw new Error(`screen capture is not a PNG: ${CAPTURE_PATH}`);
	const scaleX = png.readUInt32BE(16) / viewport.width;
	const scaleY = png.readUInt32BE(20) / viewport.height;
	if (Math.abs(scaleX - scaleY) > 0.01) {
		throw new Error(
			`window capture ${png.readUInt32BE(16)}x${png.readUInt32BE(20)} does not match viewport ${viewport.width}x${viewport.height}`,
		);
	}
	return png.toString("base64");
}

export async function readMacWindowPreviewCenterPixel(): Promise<PreviewPixelReadback> {
	return readPreviewScreenshotCenterPixel(await captureMacWindowViewport());
}

export async function waitForMacWindowPreviewColor(
	expected: readonly [number, number, number],
	label: string,
): Promise<PreviewPixelReadback> {
	let last: PreviewPixelReadback | undefined;
	await browser.waitUntil(
		async () => {
			last = await readMacWindowPreviewCenterPixel();
			return isRgbWithinTolerance(last.pixel, expected);
		},
		{
			timeout: 30_000,
			interval: 500,
			timeoutMsg: `on-screen window did not show ${label} within RGB tolerance 32; last readback was ${JSON.stringify(last)}`,
		},
	);
	if (!last)
		throw new Error(`on-screen window never produced a readback for ${label}`);
	return last;
}
