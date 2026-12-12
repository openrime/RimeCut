import { describe, expect, test } from "bun:test";
import {
	resolvePreviewRenderTime,
	shouldContinueWorkerPlayback,
	shouldRenderPreviewDuringExport,
} from "./preview-render-policy";

describe("preview render policy", () => {
	test("renders the preview unless an export is active", () => {
		expect(shouldRenderPreviewDuringExport({ isExporting: false })).toBe(true);
		expect(shouldRenderPreviewDuringExport({ isExporting: true })).toBe(false);
	});

	test("clamps the render time to the last frame time", () => {
		expect(resolvePreviewRenderTime(10, 5)).toBe(5);
		expect(resolvePreviewRenderTime(5, 10)).toBe(5);
		expect(resolvePreviewRenderTime(Number.NaN, 10)).toBe(0);
	});

	test("continues playback only after a presentation with a newer time to render", () => {
		const ready = {
			presented: true,
			isPlaying: true,
			isScrubbing: false,
			renderedTime: 4_000,
			nextTime: 8_000,
		};
		expect(shouldContinueWorkerPlayback(ready)).toBe(true);
		for (const change of [
			{ nextTime: 4_000 },
			{ nextTime: 0 },
			{ nextTime: Number.NaN },
			{ presented: false },
			{ isPlaying: false },
			{ isScrubbing: true },
		]) {
			expect(shouldContinueWorkerPlayback({ ...ready, ...change })).toBe(false);
		}
	});
});
