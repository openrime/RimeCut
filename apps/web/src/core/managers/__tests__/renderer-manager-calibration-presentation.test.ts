import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { EditorCore } from "@/core";
import type { PresentedSourceFrame } from "@/services/renderer/source-frame-observation";
import { RendererManager } from "../renderer-manager";

function fixture() {
	const assets: readonly unknown[] = [{}];
	const renderer = new RendererManager({
		media: { getAssets: () => assets },
	} as unknown as EditorCore);
	return { renderer, assets };
}

const frame = (elementId: string): PresentedSourceFrame => ({
	elementId,
	sourcePtsUs: 1_000_000,
	elementLocalTime: 0,
});

const originalDebug = process.env.NEXT_PUBLIC_ONLINE_CALIBRATION_DEBUG;

afterEach(() => {
	if (originalDebug === undefined)
		delete process.env.NEXT_PUBLIC_ONLINE_CALIBRATION_DEBUG;
	else process.env.NEXT_PUBLIC_ONLINE_CALIBRATION_DEBUG = originalDebug;
});

describe("RendererManager calibration presentation", () => {
	test("logs commit-to-present once for the committed asset list", () => {
		process.env.NEXT_PUBLIC_ONLINE_CALIBRATION_DEBUG = "1";
		const info = spyOn(console, "info").mockImplementation(() => {});
		try {
			const { renderer, assets } = fixture();
			renderer.beginCalibrationPresentation("trace", "media", "element", 1);
			renderer.markCalibrationCommitted("trace", assets);
			renderer.recordPresentedSourceFrames([frame("other")]);
			expect(info).not.toHaveBeenCalledWith(
				"[online-calibration] first-present-timing",
				expect.anything(),
			);
			renderer.recordPresentedSourceFrames([frame("element")]);
			expect(info).toHaveBeenCalledTimes(1);
			expect(info.mock.calls[0]?.[0]).toBe(
				"[online-calibration] first-present-timing",
			);
			// The marker is one-shot; later presentations must not log again.
			renderer.recordPresentedSourceFrames([frame("element")]);
			expect(info).toHaveBeenCalledTimes(1);
		} finally {
			info.mockRestore();
		}
	});

	test("reads editor media only for a committed calibration presentation", () => {
		const assets: readonly unknown[] = [{}];
		let reads = 0;
		const renderer = new RendererManager({
			media: {
				getAssets: () => {
					reads++;
					return assets;
				},
			},
		} as unknown as EditorCore);

		// Unarmed presentations stay editor-independent.
		renderer.recordPresentedSourceFrames([frame("element")]);
		// Armed but uncommitted presentations have nothing to measure yet.
		renderer.beginCalibrationPresentation("trace", "media", "element", 1);
		renderer.recordPresentedSourceFrames([frame("element")]);
		// A cancelled presentation releases its claim on media state.
		renderer.markCalibrationCommitted("trace", assets);
		renderer.cancelCalibrationPresentation("trace");
		renderer.recordPresentedSourceFrames([frame("element")]);
		expect(reads).toBe(0);

		renderer.beginCalibrationPresentation("trace", "media", "element", 1);
		renderer.markCalibrationCommitted("trace", assets);
		renderer.recordPresentedSourceFrames([frame("element")]);
		expect(reads).toBe(1);
	});

	test("ignores a frame from a replaced asset list and a cancelled trace", () => {
		process.env.NEXT_PUBLIC_ONLINE_CALIBRATION_DEBUG = "1";
		const info = spyOn(console, "info").mockImplementation(() => {});
		try {
			const { renderer, assets } = fixture();
			renderer.beginCalibrationPresentation("trace", "media", "element", 1);
			renderer.markCalibrationCommitted("trace", []);
			renderer.recordPresentedSourceFrames([frame("element")]);
			expect(info).not.toHaveBeenCalledWith(
				"[online-calibration] first-present-timing",
				expect.anything(),
			);

			renderer.beginCalibrationPresentation("trace", "media", "element", 1);
			renderer.markCalibrationCommitted("trace", assets);
			renderer.cancelCalibrationPresentation("trace");
			renderer.recordPresentedSourceFrames([frame("element")]);
			expect(info).not.toHaveBeenCalledWith(
				"[online-calibration] first-present-timing",
				expect.anything(),
			);
		} finally {
			info.mockRestore();
		}
	});
});
