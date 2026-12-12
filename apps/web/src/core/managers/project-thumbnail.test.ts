import { describe, expect, test } from "bun:test";
import { captureProjectThumbnail } from "./project-thumbnail";

describe("captureProjectThumbnail", () => {
	test("copies the current compositor surface without rendering another frame", () => {
		const drawCalls: unknown[][] = [];
		const sourceCanvas = { width: 1920, height: 1080 } as HTMLCanvasElement;
		const targetCanvas = {
			width: 0,
			height: 0,
			getContext: () => ({
				drawImage: (...args: unknown[]) => drawCalls.push(args),
			}),
			toDataURL: (type: string, quality: number) => `${type}:${quality}`,
		} as unknown as HTMLCanvasElement;

		expect(captureProjectThumbnail({ sourceCanvas, targetCanvas })).toBe(
			"image/jpeg:0.7",
		);
		expect(targetCanvas.width).toBe(480);
		expect(targetCanvas.height).toBe(270);
		expect(drawCalls).toEqual([
			[sourceCanvas, 0, 0, targetCanvas.width, targetCanvas.height],
		]);
	});

	test("keeps the existing thumbnail when no surface can be copied", () => {
		const sourceCanvas = { width: 0, height: 1080 } as HTMLCanvasElement;
		const targetCanvas = {} as HTMLCanvasElement;

		expect(captureProjectThumbnail({ sourceCanvas, targetCanvas })).toBeNull();
	});
});

test("captures a non-empty surface instead of treating it as a missing thumbnail", () => {
	const sourceCanvas = { width: 8, height: 8 } as HTMLCanvasElement;
	const targetCanvas = {
		width: 0,
		height: 0,
		getContext: () => ({ drawImage: () => {} }),
		toDataURL: () => "data:image/jpeg;base64,valid",
	} as unknown as HTMLCanvasElement;

	expect(captureProjectThumbnail({ sourceCanvas, targetCanvas })).toContain(
		"data:image/jpeg",
	);
});
