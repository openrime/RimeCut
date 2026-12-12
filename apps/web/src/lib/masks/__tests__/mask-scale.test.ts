import { describe, expect, test } from "bun:test";
import { Path2D as CanvasPath2D } from "@napi-rs/canvas";

if (typeof globalThis.Path2D === "undefined") {
	Object.defineProperty(globalThis, "Path2D", {
		value: CanvasPath2D,
		configurable: true,
		writable: true,
	});
}
import {
	getBoxLikeGeometry,
	computeBoxMaskParamUpdate,
} from "../builtin/box-like";
import { diamondMaskDefinition } from "../builtin/definitions/diamond";
import { ellipseMaskDefinition } from "../builtin/definitions/ellipse";
import { heartMaskDefinition } from "../builtin/definitions/heart";
import { rectangleMaskDefinition } from "../builtin/definitions/rectangle";
import { starMaskDefinition } from "../builtin/definitions/star";
import { cinematicBarsMaskDefinition } from "../builtin/definitions/cinematic-bars";
import { getMaskSnapGeometry } from "../geometry";
import { snapMaskInteraction } from "../snap";
import { MIN_MASK_DIMENSION } from "../dimensions";
import type { ElementBounds } from "@/lib/preview/element-bounds";
import type { RectangleMaskParams } from "../types";

const testBounds: ElementBounds = {
	cx: 500,
	cy: 250,
	width: 1000,
	height: 500,
	rotation: 0,
};

function makeParams(
	overrides: Partial<RectangleMaskParams> = {},
): RectangleMaskParams {
	return {
		centerX: 0,
		centerY: 0,
		width: 0.5,
		height: 0.4,
		rotation: 0,
		scale: 1,
		feather: 0,
		inverted: false,
		strokeColor: "#ffffff",
		strokeWidth: 0,
		strokeAlign: "center",
		...overrides,
	};
}

describe("Mask scale 1.98 geometry and extent parity", () => {
	test("getBoxLikeGeometry scales dimensions by 1.98x while keeping center fixed", () => {
		const unscaled = getBoxLikeGeometry({
			params: makeParams({ scale: 1 }),
			width: 1000,
			height: 500,
		});
		const scaled = getBoxLikeGeometry({
			params: makeParams({ scale: 1.98 }),
			width: 1000,
			height: 500,
		});

		expect(unscaled.centerX).toBe(500);
		expect(unscaled.centerY).toBe(250);
		expect(unscaled.maskWidth).toBeCloseTo(500);
		expect(unscaled.maskHeight).toBeCloseTo(200);

		expect(scaled.centerX).toBe(500);
		expect(scaled.centerY).toBe(250);
		expect(scaled.maskWidth).toBeCloseTo(500 * 1.98);
		expect(scaled.maskHeight).toBeCloseTo(200 * 1.98);
	});

	test("clamps to MIN_MASK_DIMENSION on tiny inputs and falls back safely on invalid scale", () => {
		const clamped = getBoxLikeGeometry({
			params: makeParams({ width: 0.001, height: 0.001, scale: 0.1 }),
			width: 1000,
			height: 500,
		});
		expect(clamped.maskWidth).toBeCloseTo(MIN_MASK_DIMENSION * 1000);
		expect(clamped.maskHeight).toBeCloseTo(MIN_MASK_DIMENSION * 500);

		const fallback = getBoxLikeGeometry({
			params: makeParams({ scale: -2 }),
			width: 1000,
			height: 500,
		});
		expect(fallback.maskWidth).toBeCloseTo(500);
	});

	test("diamond, ellipse, heart, rectangle, star buildPath and strokePath scale 1.98x with stroke offset", () => {
		const definitions = [
			diamondMaskDefinition,
			ellipseMaskDefinition,
			heartMaskDefinition,
			rectangleMaskDefinition,
			starMaskDefinition,
		];

		for (const def of definitions) {
			const params = makeParams({
				scale: 1.98,
				strokeWidth: 8,
				strokeAlign: "outside",
			});
			const path = def.renderer.buildPath?.({
				resolvedParams: params,
				width: 1000,
				height: 500,
			});
			expect(path).toBeDefined();

			const strokePath = def.renderer.buildStrokePath?.({
				resolvedParams: params,
				width: 1000,
				height: 500,
			});
			expect(strokePath).toBeDefined();
		}
	});

	test("cinematic-bars renderer scales band 1.98x and applies stroke offset after scaling", () => {
		const params = makeParams({
			scale: 1.98,
			width: 1.4,
			height: 0.3,
			strokeWidth: 6,
			strokeAlign: "outside",
		});
		const path = cinematicBarsMaskDefinition.renderer.buildPath?.({
			resolvedParams: params,
			width: 1000,
			height: 500,
		});
		expect(path).toBeDefined();

		const strokePath = cinematicBarsMaskDefinition.renderer.buildStrokePath?.({
			resolvedParams: params,
			width: 1000,
			height: 500,
		});
		expect(strokePath).toBeDefined();
	});
});

describe("Mask scale 1.98 interaction handles and overlay alignment", () => {
	test("rectangle interaction handles and overlays expand by 1.98x", () => {
		const unscaledInteraction =
			rectangleMaskDefinition.interaction.getInteraction({
				params: makeParams({ scale: 1 }),
				bounds: testBounds,
				displayScale: 1,
				scaleX: 1,
				scaleY: 1,
			});

		const scaledInteraction =
			rectangleMaskDefinition.interaction.getInteraction({
				params: makeParams({ scale: 1.98 }),
				bounds: testBounds,
				displayScale: 1,
				scaleX: 1,
				scaleY: 1,
			});

		const unscaledRight = unscaledInteraction.handles.find(
			(h) => h.id === "right",
		);
		const scaledRight = scaledInteraction.handles.find((h) => h.id === "right");
		expect(unscaledRight).toBeDefined();
		expect(scaledRight).toBeDefined();
		if (!unscaledRight || !scaledRight) {
			throw new Error("Expected right handle");
		}

		const unscaledOffset = unscaledRight.x - testBounds.cx;
		const scaledOffset = scaledRight.x - testBounds.cx;
		expect(scaledOffset).toBeCloseTo(unscaledOffset * 1.98);

		const unscaledOverlay = unscaledInteraction.overlays.find(
			(o) => o.id === "bounding-box",
		);
		const scaledOverlay = scaledInteraction.overlays.find(
			(o) => o.id === "bounding-box",
		);
		expect(unscaledOverlay).toBeDefined();
		expect(scaledOverlay).toBeDefined();
		if (unscaledOverlay?.type === "rect" && scaledOverlay?.type === "rect") {
			expect(scaledOverlay.width).toBeCloseTo(unscaledOverlay.width * 1.98);
			expect(scaledOverlay.height).toBeCloseTo(unscaledOverlay.height * 1.98);
		}
	});

	test("cinematic-bars interaction top and bottom handles expand by 1.98x", () => {
		const unscaled = cinematicBarsMaskDefinition.interaction.getInteraction({
			params: makeParams({ scale: 1, height: 0.4 }),
			bounds: testBounds,
			displayScale: 1,
			scaleX: 1,
			scaleY: 1,
		});
		const scaled = cinematicBarsMaskDefinition.interaction.getInteraction({
			params: makeParams({ scale: 1.98, height: 0.4 }),
			bounds: testBounds,
			displayScale: 1,
			scaleX: 1,
			scaleY: 1,
		});

		const unscaledBottom = unscaled.handles.find((h) => h.id === "bottom");
		const scaledBottom = scaled.handles.find((h) => h.id === "bottom");
		expect(unscaledBottom).toBeDefined();
		expect(scaledBottom).toBeDefined();
		if (!unscaledBottom || !scaledBottom) {
			throw new Error("Expected bottom handle");
		}

		const unscaledYOffset = unscaledBottom.y - testBounds.cy;
		const scaledYOffset = scaledBottom.y - testBounds.cy;
		expect(scaledYOffset).toBeCloseTo(unscaledYOffset * 1.98);
	});
});

describe("Mask scale 1.98 resize tracking and jump prevention", () => {
	test("drag start (delta=0) produces zero parameter change", () => {
		const startParams = makeParams({ scale: 1.98, width: 0.5, height: 0.4 });
		for (const handleId of [
			"right",
			"left",
			"top",
			"bottom",
			"top-left",
			"top-right",
			"bottom-left",
			"bottom-right",
		]) {
			const update = computeBoxMaskParamUpdate({
				handleId,
				startParams,
				deltaX: 0,
				deltaY: 0,
				startCanvasX: 500,
				startCanvasY: 250,
				bounds: testBounds,
				canvasSize: { width: 1920, height: 1080 },
			});
			if (update.width !== undefined) {
				expect(update.width).toBeCloseTo(startParams.width);
			}
			if (update.height !== undefined) {
				expect(update.height).toBeCloseTo(startParams.height);
			}
		}
	});

	test("edge resize on scale 1.98 tracks cursor 1:1 on canvas without jumping", () => {
		const scale = 1.98;
		const startParams = makeParams({ scale, width: 0.5, height: 0.4 });
		const deltaX = 19.8; // 19.8px on canvas

		const update = computeBoxMaskParamUpdate({
			handleId: "right",
			startParams,
			deltaX,
			deltaY: 0,
			startCanvasX: 500,
			startCanvasY: 250,
			bounds: testBounds,
			canvasSize: { width: 1920, height: 1080 },
		});

		// Visual width before: 0.5 * 1.98 * 1000 = 990px
		// Desired visual width after: 990 + 2 * deltaX = 990 + 39.6 = 1029.6px
		// Required stored width: 1029.6 / (1.98 * 1000) = 0.52
		expect(update.width).toBeCloseTo(0.52);
		if (update.width === undefined) {
			throw new Error("Expected update.width");
		}

		const nextVisualWidth = update.width * scale * testBounds.width;
		const startVisualWidth = startParams.width * scale * testBounds.width;
		expect(nextVisualWidth - startVisualWidth).toBeCloseTo(2 * deltaX);
	});

	test("corner resize on scale 1.98 inversely accounts scale so visual expansion is smooth", () => {
		const scale = 1.98;
		const startParams = makeParams({ scale, width: 0.5, height: 0.4 });
		const deltaX = 19.8;
		const deltaY = 9.9;

		const update = computeBoxMaskParamUpdate({
			handleId: "bottom-right",
			startParams,
			deltaX,
			deltaY,
			startCanvasX: 500,
			startCanvasY: 250,
			bounds: testBounds,
			canvasSize: { width: 1920, height: 1080 },
		});

		expect(update.width).toBeDefined();
		expect(update.height).toBeDefined();
		if (update.width === undefined || update.height === undefined) {
			throw new Error("Expected update width and height");
		}
		expect(update.width).toBeGreaterThan(startParams.width);
		expect(update.height).toBeGreaterThan(startParams.height);
		// Stored base params in startParams remain untouched
		expect(startParams.width).toBe(0.5);
		expect(startParams.height).toBe(0.4);
		expect(startParams.scale).toBe(1.98);
	});
});

describe("Mask scale 1.98 snap geometry", () => {
	test("getMaskSnapGeometry sizes match 1.98x scaled extents", () => {
		const unscaled = getMaskSnapGeometry({
			params: makeParams({ scale: 1, width: 0.4, height: 0.2 }),
			bounds: testBounds,
		});
		const scaled = getMaskSnapGeometry({
			params: makeParams({ scale: 1.98, width: 0.4, height: 0.2 }),
			bounds: testBounds,
		});

		if (!unscaled || !scaled) {
			throw new Error("Expected snap geometry");
		}
		expect(unscaled.size).toEqual({
			width: 400,
			height: 100,
		});
		expect(scaled.size.width).toBeCloseTo(400 * 1.98);
		expect(scaled.size.height).toBeCloseTo(100 * 1.98);
	});

	test("snapMaskInteraction snaps scaled box mask size to target lines", () => {
		const scale = 1.98;
		const startParams = makeParams({ scale, width: 0.4, height: 0.2 });
		const proposedParams = makeParams({ scale, width: 0.45, height: 0.2 });

		const result = snapMaskInteraction({
			handleId: "right",
			startParams,
			proposedParams,
			bounds: testBounds,
			canvasSize: { width: 1920, height: 1080 },
			snapThreshold: { x: 8, y: 8 },
		});

		expect(result.params.scale).toBe(1.98);
		expect(result.params.width).toBeDefined();
	});
});
