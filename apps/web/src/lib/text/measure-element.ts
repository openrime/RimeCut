import { CORNER_RADIUS_MIN } from "@/lib/text/background";
import { resolveNumberAtTime } from "@/lib/animation/values";
import { DEFAULTS } from "@/lib/timeline/defaults";
import type { TextElement } from "@/lib/timeline";
import {
	type TextAlign,
	type TextBackground,
	getTextVisualRect,
} from "./layout";
import {
	measureTextLayout,
	type MeasuredTextLayout,
	type TextFontWeight,
	type TextFontStyle,
	type TextDecoration,
} from "./primitives";

export interface ResolvedTextBackground {
	enabled: boolean;
	color: string;
	paddingX: number;
	paddingY: number;
	offsetX: number;
	offsetY: number;
	cornerRadius: number;
}

export interface MeasuredTextElement extends MeasuredTextLayout {
	resolvedBackground: ResolvedTextBackground;
	visualRect: { left: number; top: number; width: number; height: number };
}

let textMeasurementContext:
	| CanvasRenderingContext2D
	| OffscreenCanvasRenderingContext2D
	| null = null;

export function getTextMeasurementContext():
	| CanvasRenderingContext2D
	| OffscreenCanvasRenderingContext2D {
	if (textMeasurementContext) {
		return textMeasurementContext;
	}

	if (typeof OffscreenCanvas !== "undefined") {
		const canvas = new OffscreenCanvas(1, 1);
		const context = canvas.getContext("2d");
		if (context) {
			textMeasurementContext = context;
			return context;
		}
	}

	if (typeof document !== "undefined") {
		const canvas = document.createElement("canvas");
		const context = canvas.getContext("2d");
		if (context) {
			textMeasurementContext = context;
			return context;
		}
	}

	throw new Error("Failed to create text measurement context");
}

export function measureTextElement({
	element,
	canvasHeight,
	localTime,
	ctx,
}: {
	element: TextElement;
	canvasHeight: number;
	localTime: number;
	ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
}): MeasuredTextElement {
	const p = element.params;
	const measuredLayout = measureTextLayout({
		text: {
			content: (p.content as string) ?? "",
			fontSize: (p.fontSize as number) ?? 15,
			fontFamily: (p.fontFamily as string) ?? "Arial",
			fontWeight: ((p.fontWeight as string) ?? "normal") as TextFontWeight,
			fontStyle: ((p.fontStyle as string) ?? "normal") as TextFontStyle,
			textAlign: ((p.textAlign as string) ?? "center") as TextAlign,
			textDecoration: ((p.textDecoration as string) ??
				"none") as TextDecoration,
			letterSpacing: (p.letterSpacing as number) ?? 0,
			lineHeight: (p.lineHeight as number) ?? DEFAULTS.text.lineHeight,
		},
		canvasHeight,
		ctx,
		measureCharacters: !!element.textAnimation,
	});

	const bg: TextBackground = {
		enabled: p["background.enabled"] === true,
		color: (p["background.color"] as string) ?? "#000000",
		cornerRadius: (p["background.cornerRadius"] as number) ?? 0,
		paddingX:
			(p["background.paddingX"] as number) ?? DEFAULTS.text.background.paddingX,
		paddingY:
			(p["background.paddingY"] as number) ?? DEFAULTS.text.background.paddingY,
		offsetX:
			(p["background.offsetX"] as number) ?? DEFAULTS.text.background.offsetX,
		offsetY:
			(p["background.offsetY"] as number) ?? DEFAULTS.text.background.offsetY,
	};
	const resolvedBackground: ResolvedTextBackground = {
		...bg,
		paddingX: resolveNumberAtTime({
			baseValue: bg.paddingX ?? DEFAULTS.text.background.paddingX,
			animations: element.animations,
			propertyPath: "background.paddingX",
			localTime,
		}),
		paddingY: resolveNumberAtTime({
			baseValue: bg.paddingY ?? DEFAULTS.text.background.paddingY,
			animations: element.animations,
			propertyPath: "background.paddingY",
			localTime,
		}),
		offsetX: resolveNumberAtTime({
			baseValue: bg.offsetX ?? DEFAULTS.text.background.offsetX,
			animations: element.animations,
			propertyPath: "background.offsetX",
			localTime,
		}),
		offsetY: resolveNumberAtTime({
			baseValue: bg.offsetY ?? DEFAULTS.text.background.offsetY,
			animations: element.animations,
			propertyPath: "background.offsetY",
			localTime,
		}),
		cornerRadius: resolveNumberAtTime({
			baseValue: bg.cornerRadius ?? CORNER_RADIUS_MIN,
			animations: element.animations,
			propertyPath: "background.cornerRadius",
			localTime,
		}),
	};

	const textAlign = ((p.textAlign as string) ?? "center") as TextAlign;

	const visualRect = getTextVisualRect({
		textAlign,
		block: measuredLayout.block,
		background: resolvedBackground,
		fontSizeRatio: measuredLayout.fontSizeRatio,
	});

	return {
		...measuredLayout,
		resolvedBackground,
		visualRect,
	};
}
