import type { MediaTime } from "@/lib/wasm";
import type { ScalarAnimationKey } from "@/lib/animation/types";
import type { TemplateAsset } from "../types";

export const TPS = 120000;

export function mt(seconds: number): MediaTime {
	return Math.round(seconds * TPS) as unknown as MediaTime;
}

export function key(
	id: string,
	timeSeconds: number,
	value: number,
	segment: "linear" | "bezier" | "step" = "linear",
): ScalarAnimationKey {
	return {
		id,
		time: mt(timeSeconds),
		value,
		segmentToNext: segment,
		tangentMode: "auto" as const,
	};
}

export function fadeIn(prefix: string, startSec: number, durSec: number) {
	return {
		opacity: {
			keys: [
				key(`${prefix}-fi-1`, 0, 0, "bezier"),
				key(`${prefix}-fi-2`, durSec, 1),
			],
		},
	};
}

export function fadeInOut(
	prefix: string,
	elementDurSec: number,
	fadeDurSec = 0.3,
) {
	return {
		opacity: {
			keys: [
				key(`${prefix}-fio-1`, 0, 0, "bezier"),
				key(`${prefix}-fio-2`, fadeDurSec, 1),
				key(`${prefix}-fio-3`, elementDurSec - fadeDurSec, 1, "bezier"),
				key(`${prefix}-fio-4`, elementDurSec, 0),
			],
		},
	};
}

export function slideUpFadeIn(prefix: string, durSec: number, distance = 30) {
	return {
		opacity: {
			keys: [
				key(`${prefix}-su-o1`, 0, 0, "bezier"),
				key(`${prefix}-su-o2`, durSec, 1),
			],
		},
		"transform.positionY": {
			keys: [
				key(`${prefix}-su-y1`, 0, distance, "bezier"),
				key(`${prefix}-su-y2`, durSec, 0),
			],
		},
	};
}

export function scaleIn(prefix: string, durSec: number, from = 0.8) {
	return {
		"transform.scaleX": {
			keys: [
				key(`${prefix}-si-sx1`, 0, from, "bezier"),
				key(`${prefix}-si-sx2`, durSec, 1),
			],
		},
		"transform.scaleY": {
			keys: [
				key(`${prefix}-si-sy1`, 0, from, "bezier"),
				key(`${prefix}-si-sy2`, durSec, 1),
			],
		},
	};
}

export function slideUpFadeInOut(
	prefix: string,
	elementDurSec: number,
	enterDurSec = 0.3,
	exitDurSec = 0.3,
	distance = 30,
) {
	return {
		...fadeInOut(prefix, elementDurSec, enterDurSec),
		"transform.positionY": {
			keys: [
				key(`${prefix}-suio-y1`, 0, distance, "bezier"),
				key(`${prefix}-suio-y2`, enterDurSec, 0),
			],
		},
	};
}

export const ZERO = mt(0);

export function textElement(opts: {
	id: string;
	name: string;
	startSec: number;
	durSec: number;
	text: string;
	fontSize: number;
	fontFamily?: string;
	fontWeight?: string;
	fontStyle?: string;
	color?: string;
	textAlign?: string;
	animations?: Record<string, unknown>;
	letterSpacing?: number;
	lineHeight?: number;
	textAnimation?: import("@/lib/animation/text-animation").TextAnimationConfig;
}) {
	return {
		id: opts.id,
		type: "text" as const,
		name: opts.name,
		startTime: mt(opts.startSec),
		duration: mt(opts.durSec),
		trimStart: ZERO,
		trimEnd: ZERO,
		params: {
			content: opts.text,
			fontSize: opts.fontSize,
			fontFamily: opts.fontFamily ?? "Inter",
			fontWeight: opts.fontWeight ?? "normal",
			fontStyle: opts.fontStyle ?? "normal",
			color: opts.color ?? "#FFFFFF",
			textAlign: opts.textAlign ?? "center",
			...(opts.letterSpacing != null
				? { letterSpacing: opts.letterSpacing }
				: {}),
			...(opts.lineHeight != null ? { lineHeight: opts.lineHeight } : {}),
		},
		animations: opts.animations ?? {},
		effects: [],
		...(opts.textAnimation ? { textAnimation: opts.textAnimation } : {}),
	};
}

export function graphicElement(opts: {
	id: string;
	name: string;
	startSec: number;
	durSec: number;
	definitionId: string;
	params: Record<string, unknown>;
	animations?: Record<string, unknown>;
}) {
	return {
		id: opts.id,
		type: "graphic" as const,
		name: opts.name,
		definitionId: opts.definitionId,
		startTime: mt(opts.startSec),
		duration: mt(opts.durSec),
		trimStart: ZERO,
		trimEnd: ZERO,
		params: opts.params,
		effects: [],
		masks: [],
		animations: opts.animations ?? {},
	};
}

export function bgRect(opts: {
	id?: string;
	durSec: number;
	fill: string;
	animations?: Record<string, unknown>;
}) {
	return graphicElement({
		id: opts.id ?? "bg-rect",
		name: "Background",
		startSec: 0,
		durSec: opts.durSec,
		definitionId: "rectangle",
		params: {
			fill: opts.fill,
			stroke: "#000000",
			strokeWidth: 0,
			strokeAlign: "center",
			cornerRadius: 0,
		},
		animations: opts.animations,
	});
}

export function gradientBg(opts: {
	id?: string;
	durSec: number;
	colorA: string;
	colorB: string;
	angle?: number;
}) {
	return graphicElement({
		id: opts.id ?? "bg-gradient",
		name: "Gradient Background",
		startSec: 0,
		durSec: opts.durSec,
		definitionId: "gradient-rectangle",
		params: {
			colorA: opts.colorA,
			colorB: opts.colorB,
			angle: opts.angle ?? 135,
		},
	});
}

export function makeScene(opts: {
	id: string;
	name: string;
	overlayTracks: Array<{
		id: string;
		name: string;
		type: "text" | "graphic";
		elements: unknown[];
	}>;
	mainElements: unknown[];
}) {
	return {
		id: opts.id,
		name: opts.name,
		isMain: true,
		tracks: {
			overlay: opts.overlayTracks.map((t) => ({
				id: t.id,
				name: t.name,
				type: t.type,
				elements: t.elements,
				hidden: false,
			})),
			main: {
				id: "track-main",
				name: "Main",
				type: "video" as const,
				elements:
					opts.mainElements as import("@/lib/timeline/types").VideoElement[],
				transitions: [],
				muted: false,
				hidden: false,
			},
			audio: [],
		},
		bookmarks: [],
		createdAt: new Date("2025-01-01"),
		updatedAt: new Date("2025-01-01"),
	};
}

export function durationParam(defaultSec: number, min = 3, max = 15) {
	return {
		key: "duration",
		label: "Duration",
		type: "duration" as const,
		default: defaultSec,
		min,
		max,
		group: "Duration",
		bindings: [],
	};
}

export function textParam(
	key: string,
	label: string,
	defaultValue: string,
	elementId: string,
	group = "Text",
) {
	return {
		key,
		label,
		type: "text" as const,
		default: defaultValue,
		group,
		bindings: [
			{
				target: {
					type: "element-prop" as const,
					elementId,
					path: "params.content",
				},
			},
		],
	};
}

export function colorParam(
	key: string,
	label: string,
	defaultValue: string,
	bindings: Array<{ elementId: string; path: string }>,
	group = "Color",
) {
	return {
		key,
		label,
		type: "color" as const,
		default: defaultValue,
		group,
		bindings: bindings.map((b) => ({
			target: {
				type: "element-prop" as const,
				elementId: b.elementId,
				path: b.path,
			},
		})),
	};
}

export function videoPlaceholder(opts: {
	id?: string;
	durSec: number;
	assetId: string;
}) {
	return {
		id: opts.id ?? "bg-video",
		type: "video" as const,
		name: "Background Video",
		mediaId: opts.assetId,
		startTime: mt(0),
		duration: mt(opts.durSec),
		trimStart: ZERO,
		trimEnd: ZERO,
		params: {},
		effects: [],
		masks: [],
		replaceable: true,
	};
}

export function placeholderAsset(opts: {
	id?: string;
	name?: string;
	type?: "image" | "video";
}): TemplateAsset {
	return {
		id: opts.id ?? "asset-placeholder",
		type: opts.type ?? "image",
		name: opts.name ?? "Placeholder",
		url: "/effects/template_thumb.webp",
		placeholder: true,
	};
}
