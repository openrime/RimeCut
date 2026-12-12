import { describe, expect, test } from "bun:test";
import { renderGaugeSprite } from "../sprite-renderer";
import type { GaugeSprite } from "../sprite-model";
import type { PartState } from "../driver-engine";

/**
 * Unit-level seam: bun has no canvas implementation, so these tests
 * record the drawing command stream (the GraphicNode/definition.render
 * precedent — rasterization itself is covered by the dual-environment
 * golden tests where real canvases exist).
 */
interface RecordedCommand {
	op: string;
	args: unknown[];
}

class RecordingContext {
	commands: RecordedCommand[] = [];

	private record(op: string, ...args: unknown[]) {
		this.commands.push({ op, args });
	}

	// State setters captured for assertion.
	save(): void {
		this.record("save");
	}
	restore(): void {
		this.record("restore");
	}
	translate(x: number, y: number): void {
		this.record("translate", x, y);
	}
	rotate(a: number): void {
		this.record("rotate", a);
	}
	beginPath(): void {
		this.record("beginPath");
	}
	closePath(): void {
		this.record("closePath");
	}
	moveTo(x: number, y: number): void {
		this.record("moveTo", x, y);
	}
	lineTo(x: number, y: number): void {
		this.record("lineTo", x, y);
	}
	arc(cx: number, cy: number, r: number, a1: number, a2: number): void {
		this.record("arc", cx, cy, r, a1, a2);
	}
	rect(x: number, y: number, w: number, h: number): void {
		this.record("rect", x, y, w, h);
	}
	roundRect(x: number, y: number, w: number, h: number, r: number): void {
		this.record("roundRect", x, y, w, h, r);
	}
	clip(): void {
		this.record("clip");
	}
	fill(): void {
		this.record("fill");
	}
	fillText(text: string, x: number, y: number): void {
		this.record("fillText", text, x, y);
	}
	stroke(): void {
		this.record("stroke");
	}
}

function ctxRecorder() {
	return new RecordingContext();
}

const SPRITE: GaugeSprite = {
	width: 128,
	height: 128,
	anchors: [{ part: "needle", x: 64, y: 64 }],
	layers: [
		{ kind: "circle", cx: 64, cy: 64, r: 60, fill: "#111111" },
		{
			kind: "needle",
			part: "needle",
			cx: 64,
			cy: 64,
			length: 50,
			baseWidth: 0.1,
			fill: "#ffffff",
		},
	],
};

describe("renderGaugeSprite", () => {
	test("rotation state rotates around the part anchor", () => {
		const ctx = ctxRecorder();
		renderGaugeSprite({
			ctx: ctx as unknown as OffscreenCanvasRenderingContext2D,
			sprite: SPRITE,
			states: [{ part: "needle", rotationDeg: 90 }],
		});
		const rotate = ctx.commands.find((c) => c.op === "rotate");
		expect(rotate).toBeDefined();
		// 90° in radians.
		expect(rotate?.args[0]).toBeCloseTo(Math.PI / 2);
		const translates = ctx.commands.filter((c) => c.op === "translate");
		// Pivot in, pivot out.
		expect(translates[0]?.args).toEqual([64, 64]);
		expect(translates[1]?.args).toEqual([-64, -64]);
	});

	test("visible=false skips the part's drawing commands", () => {
		const shown = ctxRecorder();
		const hidden = ctxRecorder();
		renderGaugeSprite({
			ctx: shown as unknown as OffscreenCanvasRenderingContext2D,
			sprite: SPRITE,
			states: [{ part: "needle", rotationDeg: 0 }],
		});
		renderGaugeSprite({
			ctx: hidden as unknown as OffscreenCanvasRenderingContext2D,
			sprite: SPRITE,
			states: [{ part: "needle", visible: false }],
		});
		const shownNeedle = shown.commands.filter((c) => c.op === "moveTo");
		const hiddenNeedle = hidden.commands.filter((c) => c.op === "moveTo");
		expect(shownNeedle.length).toBe(1);
		expect(hiddenNeedle.length).toBe(0);
	});

	test("fill state clips a rect layer along x", () => {
		const sprite: GaugeSprite = {
			width: 128,
			height: 128,
			anchors: [],
			layers: [
				{
					kind: "rect",
					part: "bar",
					x: 14,
					y: 54,
					width: 100,
					height: 20,
					fill: "#00ff00",
				},
			],
		};
		const ctx = ctxRecorder();
		renderGaugeSprite({
			ctx: ctx as unknown as OffscreenCanvasRenderingContext2D,
			sprite,
			states: [{ part: "bar", fill: 0.5 }],
		});
		const clipRect = ctx.commands.find(
			(c) => c.op === "rect" && (c.args[2] as number) === 50,
		);
		expect(clipRect).toBeDefined();
		expect(clipRect?.args[0]).toBe(14);
	});

	test("text state overrides the layer text", () => {
		const sprite: GaugeSprite = {
			width: 128,
			height: 128,
			anchors: [],
			layers: [
				{
					kind: "text",
					part: "value",
					x: 64,
					y: 64,
					fontSize: 50,
					anchor: "middle",
				},
			],
		};
		const ctx = ctxRecorder();
		renderGaugeSprite({
			ctx: ctx as unknown as OffscreenCanvasRenderingContext2D,
			sprite,
			states: [{ part: "value", text: "37" }],
		});
		const fillText = ctx.commands.find((c) => c.op === "fillText");
		expect(fillText?.args[0]).toBe("37");
	});
});
