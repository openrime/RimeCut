import { describe, expect, test } from "bun:test";

import {
	canvasToOverlay,
	positionToOverlay,
	screenPixelsToLogicalThreshold,
	screenToCanvas,
	type PreviewViewportGeometry,
} from "../preview-coords";

type CoordinateGolden = Readonly<{
	name: string;
	geometry: PreviewViewportGeometry;
	client: Readonly<{ x: number; y: number }>;
	expectedCanvas: Readonly<{ x: number; y: number }>;
	expectedOverlay: Readonly<{ x: number; y: number }>;
}>;

const viewportRect = { left: 12, top: 24 } as DOMRect;

const GOLDENS: readonly CoordinateGolden[] = [
	{
		name: "16:9 scene letterboxed vertically in a portrait preview",
		geometry: {
			canvasWidth: 1920,
			canvasHeight: 1080,
			centerX: 960,
			centerY: 540,
			scale: 0.203125,
			viewportWidth: 390,
			viewportHeight: 844,
		},
		client: { x: 207, y: 446 },
		expectedCanvas: { x: 960, y: 540 },
		expectedOverlay: { x: 195, y: 422 },
	},
	{
		name: "9:16 scene letterboxed horizontally in a landscape preview",
		geometry: {
			canvasWidth: 1080,
			canvasHeight: 1920,
			centerX: 540,
			centerY: 960,
			scale: 0.203125,
			viewportWidth: 844,
			viewportHeight: 390,
		},
		client: { x: 434, y: 219 },
		expectedCanvas: { x: 540, y: 960 },
		expectedOverlay: { x: 422, y: 195 },
	},
	{
		name: "touch point on a 30 degree rotated element corner",
		geometry: {
			canvasWidth: 1920,
			canvasHeight: 1080,
			centerX: 960,
			centerY: 540,
			scale: 0.203125,
			viewportWidth: 390,
			viewportHeight: 844,
		},
		client: { x: 305.94790124598853, y: 434.64844617413144 },
		expectedCanvas: { x: 1447.1281292110205, y: 484.11542731880104 },
		expectedOverlay: { x: 293.94790124598853, y: 410.64844617413144 },
	},
	{
		name: "scaled and panned desktop preview",
		geometry: {
			canvasWidth: 1920,
			canvasHeight: 1080,
			centerX: 1100,
			centerY: 500,
			scale: 0.75,
			viewportWidth: 960,
			viewportHeight: 600,
		},
		client: { x: 27, y: 556.5 },
		expectedCanvas: { x: 480, y: 810 },
		expectedOverlay: { x: 15, y: 532.5 },
	},
];

describe("preview coordinate goldens", () => {
	test("maps mouse and touch client points through the shared preview-to-scene transform", () => {
		for (const golden of GOLDENS) {
			const canvas = screenToCanvas({
				clientX: golden.client.x,
				clientY: golden.client.y,
				geometry: golden.geometry,
				viewportRect,
			});
			expect(canvas.x, golden.name).toBeCloseTo(golden.expectedCanvas.x, 10);
			expect(canvas.y, golden.name).toBeCloseTo(golden.expectedCanvas.y, 10);

			const overlay = canvasToOverlay({
				canvasX: canvas.x,
				canvasY: canvas.y,
				geometry: golden.geometry,
			});
			expect(overlay.x, golden.name).toBeCloseTo(golden.expectedOverlay.x, 10);
			expect(overlay.y, golden.name).toBeCloseTo(golden.expectedOverlay.y, 10);
		}
	});

	test("maps scene positions and screen-sized hit thresholds with the same scale", () => {
		const geometry = GOLDENS[3].geometry;
		const overlay = positionToOverlay({
			positionX: -480,
			positionY: 270,
			geometry,
		});
		expect(overlay).toEqual({ x: 15, y: 532.5 });
		expect(
			screenPixelsToLogicalThreshold({ geometry, screenPixels: 18 }),
		).toEqual({ x: 24, y: 24 });
	});
});
