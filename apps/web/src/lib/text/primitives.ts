import type {
	TextCanvasContext,
	TextBlockMeasurement,
} from "@/lib/text/layout";
import {
	type TextAnimationConfig,
	splitTextIntoUnits,
	evaluateTextUnitTransform,
} from "@/lib/animation/text-animation";
import { DEFAULTS } from "@/lib/timeline/defaults";
import { clamp } from "@/utils/math";
import { CORNER_RADIUS_MAX, CORNER_RADIUS_MIN } from "./background";
import {
	drawTextDecoration,
	getTextBackgroundRect,
	measureTextBlock,
	setCanvasLetterSpacing,
} from "./layout";
import { FONT_SIZE_SCALE_REFERENCE } from "./typography";

export type TextAlign = "left" | "center" | "right";
export type TextFontWeight = "normal" | "bold";
export type TextFontStyle = "normal" | "italic";
export type TextDecoration = "none" | "underline" | "line-through";

export interface TextLayoutParams {
	content: string;
	fontSize: number;
	fontFamily: string;
	fontWeight: TextFontWeight;
	fontStyle: TextFontStyle;
	textAlign: TextAlign;
	textDecoration?: TextDecoration;
	letterSpacing?: number;
	lineHeight?: number;
}

export interface ResolvedTextLayout {
	scaledFontSize: number;
	fontString: string;
	letterSpacing: number;
	lineHeightPx: number;
	fontSizeRatio: number;
	textAlign: TextAlign;
	textDecoration: TextDecoration;
}

export interface MeasuredTextLayout extends ResolvedTextLayout {
	lines: string[];
	lineMetrics: TextMetrics[];
	block: TextBlockMeasurement;
	characterWidths?: number[][];
}

export interface ResolvedTextBackgroundLike {
	enabled: boolean;
	color: string;
	paddingX: number;
	paddingY: number;
	offsetX: number;
	offsetY: number;
	cornerRadius: number;
}

export function quoteFontFamily({
	fontFamily,
}: {
	fontFamily: string;
}): string {
	return `"${fontFamily.replace(/"/g, '\\"')}"`;
}

export function buildTextFontString({
	fontFamily,
	fontWeight,
	fontStyle,
	scaledFontSize,
}: {
	fontFamily: string;
	fontWeight: TextFontWeight;
	fontStyle: TextFontStyle;
	scaledFontSize: number;
}): string {
	return `${fontStyle} ${fontWeight} ${scaledFontSize}px ${quoteFontFamily({ fontFamily })}, sans-serif`;
}

export function resolveTextLayout({
	text,
	canvasHeight,
}: {
	text: TextLayoutParams;
	canvasHeight: number;
}): ResolvedTextLayout {
	const scaledFontSize =
		text.fontSize * (canvasHeight / FONT_SIZE_SCALE_REFERENCE);
	const fontWeight = text.fontWeight === "bold" ? "bold" : "normal";
	const fontStyle = text.fontStyle === "italic" ? "italic" : "normal";
	const letterSpacing = text.letterSpacing ?? DEFAULTS.text.letterSpacing;
	const lineHeightPx =
		scaledFontSize * (text.lineHeight ?? DEFAULTS.text.lineHeight);
	const fontSizeRatio = text.fontSize / DEFAULTS.text.element.fontSize;

	return {
		scaledFontSize,
		fontString: buildTextFontString({
			fontFamily: text.fontFamily,
			fontWeight,
			fontStyle,
			scaledFontSize,
		}),
		letterSpacing,
		lineHeightPx,
		fontSizeRatio,
		textAlign: text.textAlign,
		textDecoration: text.textDecoration ?? "none",
	};
}

export function measureTextLayout({
	text,
	canvasHeight,
	ctx,
	measureCharacters = false,
}: {
	text: TextLayoutParams;
	canvasHeight: number;
	ctx: TextCanvasContext;
	measureCharacters?: boolean;
}): MeasuredTextLayout {
	const resolvedLayout = resolveTextLayout({ text, canvasHeight });
	const lines = text.content.split("\n");

	ctx.save();
	ctx.font = resolvedLayout.fontString;
	ctx.textBaseline = "middle";
	setCanvasLetterSpacing({
		ctx,
		letterSpacingPx: resolvedLayout.letterSpacing,
	});
	const lineMetrics = lines.map((line) => ctx.measureText(line));

	let characterWidths: number[][] | undefined;
	if (measureCharacters) {
		characterWidths = lines.map((line) => {
			const chars = [...line];
			return chars.map((ch) => ctx.measureText(ch).width);
		});
	}

	ctx.restore();

	const block = measureTextBlock({
		lineMetrics,
		lineHeightPx: resolvedLayout.lineHeightPx,
	});

	return {
		...resolvedLayout,
		lines,
		lineMetrics,
		block,
		characterWidths,
	};
}

export function drawMeasuredTextLayout({
	ctx,
	layout,
	textColor,
	background,
	backgroundColor,
	textBaseline = "middle",
}: {
	ctx: TextCanvasContext;
	layout: MeasuredTextLayout;
	textColor: string;
	background?: ResolvedTextBackgroundLike | null;
	backgroundColor?: string;
	textBaseline?: CanvasTextBaseline;
}): void {
	ctx.font = layout.fontString;
	ctx.textAlign = layout.textAlign;
	ctx.textBaseline = textBaseline;
	ctx.fillStyle = textColor;
	setCanvasLetterSpacing({ ctx, letterSpacingPx: layout.letterSpacing });

	if (
		background?.enabled &&
		backgroundColor &&
		backgroundColor !== "transparent" &&
		layout.lines.length > 0
	) {
		const backgroundRect = getTextBackgroundRect({
			textAlign: layout.textAlign,
			block: layout.block,
			background: {
				...background,
				color: backgroundColor,
			},
			fontSizeRatio: layout.fontSizeRatio,
		});
		if (backgroundRect) {
			const p =
				clamp({
					value: background.cornerRadius,
					min: CORNER_RADIUS_MIN,
					max: CORNER_RADIUS_MAX,
				}) / 100;
			const radius =
				(Math.min(backgroundRect.width, backgroundRect.height) / 2) * p;
			ctx.fillStyle = backgroundColor;
			ctx.beginPath();
			ctx.roundRect(
				backgroundRect.left,
				backgroundRect.top,
				backgroundRect.width,
				backgroundRect.height,
				radius,
			);
			ctx.fill();
			ctx.fillStyle = textColor;
		}
	}

	for (let index = 0; index < layout.lines.length; index++) {
		const lineY = index * layout.lineHeightPx - layout.block.visualCenterOffset;
		ctx.fillText(layout.lines[index], 0, lineY);
		drawTextDecoration({
			ctx,
			textDecoration: layout.textDecoration,
			lineWidth: layout.lineMetrics[index].width,
			lineY,
			metrics: layout.lineMetrics[index],
			scaledFontSize: layout.scaledFontSize,
			textAlign: layout.textAlign,
		});
	}
}

export function strokeMeasuredTextLayout({
	ctx,
	layout,
	strokeColor,
	strokeWidth,
	textBaseline = "middle",
}: {
	ctx: TextCanvasContext;
	layout: MeasuredTextLayout;
	strokeColor: string;
	strokeWidth: number;
	textBaseline?: CanvasTextBaseline;
}): void {
	ctx.font = layout.fontString;
	ctx.textAlign = layout.textAlign;
	ctx.textBaseline = textBaseline;
	ctx.strokeStyle = strokeColor;
	ctx.lineWidth = strokeWidth;
	ctx.lineJoin = "round";
	ctx.lineCap = "round";
	setCanvasLetterSpacing({ ctx, letterSpacingPx: layout.letterSpacing });

	for (let index = 0; index < layout.lines.length; index++) {
		const lineY = index * layout.lineHeightPx - layout.block.visualCenterOffset;
		ctx.strokeText(layout.lines[index], 0, lineY);
	}
}

export function drawAnimatedText({
	ctx,
	layout,
	textColor,
	background,
	backgroundColor,
	textBaseline = "middle",
	config,
	localTime,
	elementDuration,
}: {
	ctx: TextCanvasContext;
	layout: MeasuredTextLayout;
	textColor: string;
	background?: ResolvedTextBackgroundLike | null;
	backgroundColor?: string;
	textBaseline?: CanvasTextBaseline;
	config: TextAnimationConfig;
	localTime: number;
	elementDuration: number;
}): void {
	ctx.font = layout.fontString;
	ctx.textBaseline = textBaseline;
	setCanvasLetterSpacing({ ctx, letterSpacingPx: layout.letterSpacing });

	if (
		background?.enabled &&
		backgroundColor &&
		backgroundColor !== "transparent" &&
		layout.lines.length > 0
	) {
		const backgroundRect = getTextBackgroundRect({
			textAlign: layout.textAlign,
			block: layout.block,
			background: {
				...background,
				color: backgroundColor,
			},
			fontSizeRatio: layout.fontSizeRatio,
		});
		if (backgroundRect) {
			const p =
				clamp({
					value: background.cornerRadius,
					min: CORNER_RADIUS_MIN,
					max: CORNER_RADIUS_MAX,
				}) / 100;
			const radius =
				(Math.min(backgroundRect.width, backgroundRect.height) / 2) * p;
			ctx.fillStyle = backgroundColor;
			ctx.beginPath();
			ctx.roundRect(
				backgroundRect.left,
				backgroundRect.top,
				backgroundRect.width,
				backgroundRect.height,
				radius,
			);
			ctx.fill();
		}
	}

	const animUnit = config.entrance?.unit ?? config.exit?.unit ?? "character";
	const allUnits: { text: string; lineIndex: number }[] = [];

	if (animUnit === "line") {
		for (let i = 0; i < layout.lines.length; i++) {
			allUnits.push({ text: layout.lines[i], lineIndex: i });
		}
	} else {
		for (let i = 0; i < layout.lines.length; i++) {
			const lineUnits = splitTextIntoUnits(layout.lines[i], animUnit);
			for (const unit of lineUnits) {
				allUnits.push({ text: unit, lineIndex: i });
			}
		}
	}

	const totalUnits = allUnits.length;
	const charWidths = layout.characterWidths;

	let globalCharIndex = 0;
	const lineCharConsumed: Record<number, number> = {};

	for (let unitIdx = 0; unitIdx < totalUnits; unitIdx++) {
		const { text: unitText, lineIndex } = allUnits[unitIdx];

		const transform = evaluateTextUnitTransform({
			unitIndex: unitIdx,
			totalUnits,
			localTime,
			elementDuration,
			config,
			fontSize: layout.scaledFontSize,
		});

		if (transform.opacity <= 0) {
			if (animUnit === "character") {
				globalCharIndex += 1;
			} else if (animUnit === "word") {
				globalCharIndex += [...unitText].length;
			}
			if (!lineCharConsumed[lineIndex]) lineCharConsumed[lineIndex] = 0;
			lineCharConsumed[lineIndex] += [...unitText].length;
			continue;
		}

		const lineY =
			lineIndex * layout.lineHeightPx - layout.block.visualCenterOffset;

		let unitX: number;
		if (animUnit === "line") {
			unitX = 0;
		} else {
			const consumed = lineCharConsumed[lineIndex] ?? 0;
			const lineWidth = layout.lineMetrics[lineIndex].width;

			let offsetFromLeft = 0;
			if (charWidths?.[lineIndex]) {
				for (let c = 0; c < consumed; c++) {
					offsetFromLeft += charWidths[lineIndex][c] ?? 0;
				}
			} else {
				const totalLineChars = [...layout.lines[lineIndex]].length;
				if (totalLineChars > 0) {
					offsetFromLeft = (consumed / totalLineChars) * lineWidth;
				}
			}

			if (layout.textAlign === "center") {
				unitX = -lineWidth / 2 + offsetFromLeft;
			} else if (layout.textAlign === "right") {
				unitX = -lineWidth + offsetFromLeft;
			} else {
				unitX = offsetFromLeft;
			}
		}

		ctx.save();
		ctx.translate(unitX + transform.translateX, lineY + transform.translateY);

		if (transform.scaleX !== 1 || transform.scaleY !== 1) {
			ctx.scale(transform.scaleX, transform.scaleY);
		}
		if (transform.rotate !== 0) {
			ctx.rotate(transform.rotate);
		}

		ctx.globalAlpha *= transform.opacity;
		ctx.fillStyle = textColor;
		ctx.textAlign = animUnit === "line" ? layout.textAlign : "left";
		ctx.fillText(unitText, 0, 0);
		ctx.restore();

		if (!lineCharConsumed[lineIndex]) lineCharConsumed[lineIndex] = 0;
		lineCharConsumed[lineIndex] += [...unitText].length;

		if (animUnit === "character") {
			globalCharIndex += 1;
		} else if (animUnit === "word") {
			globalCharIndex += [...unitText].length;
		}
	}
}
