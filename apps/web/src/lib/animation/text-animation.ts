import type { NormalizedCubicBezier } from "./types";
import { getBezierPoint } from "./bezier";

export type TextAnimationType =
	| "typewriter"
	| "fade-per-char"
	| "bounce-in"
	| "slide-up"
	| "wave";

export type TextAnimationExitType = "fade-out" | "dissolve" | "slide-down";

export type TextAnimationUnit = "character" | "word" | "line";

export interface TextAnimationPhase {
	type: string;
	duration: number;
	stagger: number;
	unit: TextAnimationUnit;
	easing: NormalizedCubicBezier;
}

export interface TextAnimationEntrance extends TextAnimationPhase {
	type: TextAnimationType;
}

export interface TextAnimationExit extends TextAnimationPhase {
	type: TextAnimationExitType;
}

export interface TextAnimationConfig {
	entrance?: TextAnimationEntrance;
	exit?: TextAnimationExit;
}

export interface TextUnitTransform {
	opacity: number;
	translateX: number;
	translateY: number;
	scaleX: number;
	scaleY: number;
	rotate: number;
}

const IDENTITY_TRANSFORM: TextUnitTransform = {
	opacity: 1,
	translateX: 0,
	translateY: 0,
	scaleX: 1,
	scaleY: 1,
	rotate: 0,
};

function evaluateCubicBezierEasing(
	t: number,
	easing: NormalizedCubicBezier,
): number {
	if (t <= 0) return 0;
	if (t >= 1) return 1;

	let lower = 0;
	let upper = 1;
	for (let i = 0; i < 20; i++) {
		const mid = (lower + upper) / 2;
		const x = getBezierPoint({
			progress: mid,
			p0: 0,
			p1: easing[0],
			p2: easing[2],
			p3: 1,
		});
		if (x < t) {
			lower = mid;
		} else {
			upper = mid;
		}
	}

	const solved = (lower + upper) / 2;
	return getBezierPoint({
		progress: solved,
		p0: 0,
		p1: easing[1],
		p2: easing[3],
		p3: 1,
	});
}

function computeEntranceTransform(
	type: TextAnimationType,
	progress: number,
	fontSize: number,
): TextUnitTransform {
	switch (type) {
		case "typewriter":
			return {
				...IDENTITY_TRANSFORM,
				opacity: progress > 0 ? 1 : 0,
			};
		case "fade-per-char":
			return {
				...IDENTITY_TRANSFORM,
				opacity: progress,
			};
		case "bounce-in": {
			const overshoot =
				progress < 1 ? 1 + 0.3 * Math.sin(progress * Math.PI) : 1;
			const scale = progress * overshoot;
			return {
				...IDENTITY_TRANSFORM,
				opacity: Math.min(progress * 2, 1),
				scaleX: scale,
				scaleY: scale,
			};
		}
		case "slide-up":
			return {
				...IDENTITY_TRANSFORM,
				opacity: progress,
				translateY: (1 - progress) * fontSize * 0.5,
			};
		case "wave": {
			return {
				...IDENTITY_TRANSFORM,
				opacity: Math.min(progress * 2, 1),
				translateY: (1 - progress) * fontSize * -0.3,
			};
		}
	}
}

function computeExitTransform(
	type: TextAnimationExitType,
	progress: number,
	fontSize: number,
): TextUnitTransform {
	const remaining = 1 - progress;
	switch (type) {
		case "fade-out":
			return { ...IDENTITY_TRANSFORM, opacity: remaining };
		case "dissolve":
			return {
				...IDENTITY_TRANSFORM,
				opacity: remaining,
				scaleX: 1 + progress * 0.2,
				scaleY: 1 + progress * 0.2,
			};
		case "slide-down":
			return {
				...IDENTITY_TRANSFORM,
				opacity: remaining,
				translateY: progress * fontSize * 0.5,
			};
	}
}

export function splitTextIntoUnits(
	text: string,
	unit: TextAnimationUnit,
): string[] {
	switch (unit) {
		case "character":
			return [...text];
		case "word":
			return text.match(/\S+|\s+/g) ?? [text];
		case "line":
			return text.split("\n");
	}
}

export function evaluateTextUnitTransform({
	unitIndex,
	totalUnits,
	localTime,
	elementDuration,
	config,
	fontSize,
}: {
	unitIndex: number;
	totalUnits: number;
	localTime: number;
	elementDuration: number;
	config: TextAnimationConfig;
	fontSize: number;
}): TextUnitTransform {
	let result = { ...IDENTITY_TRANSFORM };

	if (config.entrance) {
		const { duration, stagger, easing, type } = config.entrance;
		const unitStartTime = stagger * unitIndex;
		if (duration > 0) {
			const rawProgress = (localTime - unitStartTime) / duration;
			const clampedProgress = Math.max(0, Math.min(1, rawProgress));
			const easedProgress = evaluateCubicBezierEasing(clampedProgress, easing);
			result = computeEntranceTransform(type, easedProgress, fontSize);
		}
	}

	if (config.exit) {
		const { duration, stagger, easing, type } = config.exit;
		const totalExitSpan = duration + stagger * Math.max(0, totalUnits - 1);
		const exitStartTime = elementDuration - totalExitSpan;
		const unitStartTime = exitStartTime + stagger * unitIndex;

		if (duration > 0 && localTime >= exitStartTime) {
			const rawProgress = (localTime - unitStartTime) / duration;
			const clampedProgress = Math.max(0, Math.min(1, rawProgress));
			const easedProgress = evaluateCubicBezierEasing(clampedProgress, easing);
			const exitTransform = computeExitTransform(type, easedProgress, fontSize);
			result = {
				opacity: result.opacity * exitTransform.opacity,
				translateX: result.translateX + exitTransform.translateX,
				translateY: result.translateY + exitTransform.translateY,
				scaleX: result.scaleX * exitTransform.scaleX,
				scaleY: result.scaleY * exitTransform.scaleY,
				rotate: result.rotate + exitTransform.rotate,
			};
		}
	}

	return result;
}

export const EASE_OUT: NormalizedCubicBezier = [0.0, 0.0, 0.58, 1.0];
export const EASE_IN_OUT: NormalizedCubicBezier = [0.42, 0.0, 0.58, 1.0];
export const EASE_OUT_BACK: NormalizedCubicBezier = [0.34, 1.56, 0.64, 1.0];
export const EASE_OUT_CUBIC: NormalizedCubicBezier = [0.33, 1.0, 0.68, 1.0];
export const LINEAR: NormalizedCubicBezier = [0.0, 0.0, 1.0, 1.0];

export interface TextAnimationPreset {
	id: string;
	name: string;
	config: TextAnimationConfig;
}

export const TEXT_ANIMATION_PRESETS: TextAnimationPreset[] = [
	{
		id: "typewriter",
		name: "Typewriter",
		config: {
			entrance: {
				type: "typewriter",
				duration: 1200,
				stagger: 2400,
				unit: "character",
				easing: LINEAR,
			},
		},
	},
	{
		id: "fade-per-char",
		name: "Fade In (Character)",
		config: {
			entrance: {
				type: "fade-per-char",
				duration: 12000,
				stagger: 1200,
				unit: "character",
				easing: EASE_OUT,
			},
		},
	},
	{
		id: "bounce-in",
		name: "Bounce In",
		config: {
			entrance: {
				type: "bounce-in",
				duration: 18000,
				stagger: 2400,
				unit: "character",
				easing: EASE_OUT_BACK,
			},
		},
	},
	{
		id: "slide-up",
		name: "Slide Up",
		config: {
			entrance: {
				type: "slide-up",
				duration: 18000,
				stagger: 6000,
				unit: "word",
				easing: EASE_OUT_CUBIC,
			},
		},
	},
	{
		id: "wave",
		name: "Wave",
		config: {
			entrance: {
				type: "wave",
				duration: 24000,
				stagger: 1800,
				unit: "character",
				easing: EASE_IN_OUT,
			},
		},
	},
];

export function getTextAnimationPreset(
	id: string,
): TextAnimationPreset | undefined {
	return TEXT_ANIMATION_PRESETS.find((p) => p.id === id);
}
