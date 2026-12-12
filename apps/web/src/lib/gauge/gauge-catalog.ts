import { DEFAULT_MOTION_ATTITUDE_PROPS } from "./motion-attitude";
import {
	UNIT_SYSTEM_TARGETS,
	hasLinearConversion,
	type PartDriver,
} from "./driver-engine";
import type { GaugeSprite } from "./sprite-model";

/**
 * Gauge catalog (design doc §3.3): pure data — inputs, drivers, sprite,
 * props. No draw code lives here; the driver engine + sprite renderer
 * consume definitions. Adding a widget = adding catalog data + sprite
 * assets, zero engine changes.
 */

export interface GaugeInputSlot {
	id: string;
	labelKey: string;
	/** Expected canonical unit ("m/s" | "m" | "W" | ...); "any" accepts any scalar. */
	unit: string;
	kind: "scalar" | "discrete" | "any";
	required: boolean;
}

export interface GaugePropSpec {
	id: string;
	labelKey: string;
	kind: "number" | "boolean" | "string";
	default?: number | boolean | string;
}

export interface GaugeDefinition {
	id: string;
	labelKey: string;
	/** Panel thumbnail URL (static SVG under /gauges). */
	thumb: string;
	/** Intrinsic size in px; normalization base for transforms. */
	size: { width: number; height: number };
	inputs: readonly GaugeInputSlot[];
	sprite: GaugeSprite;
	drivers: readonly PartDriver[];
	props?: readonly GaugePropSpec[];
	defaultBindings: Record<string, string>;
}

const SCALAR_VALUE_SLOT: GaugeInputSlot = {
	id: "value",
	labelKey: "gauge.slot.value",
	unit: "any",
	kind: "scalar",
	required: true,
};

const DISCRETE_FIX_SLOT: GaugeInputSlot = {
	id: "fix",
	labelKey: "gauge.slot.fix",
	unit: "",
	kind: "discrete",
	required: false,
};

/**
 * gpx2video Theme defaults (src/videowidget.cpp:91-119) that our P1
 * widgets reuse: 300° sweep, green primary / red secondary, white ticks
 * and needle, square cap. Geometry follows arc.cpp scale()/locate().
 */
export const GPX2VIDEO_THEME = {
	gaugeAngle: 300,
	gaugePrimaryColor: "rgba(0, 204, 0, 0.8)",
	gaugeSecondaryColor: "rgba(255, 0, 0, 1)",
	tickColor: "#ffffff",
	needleColor: "#ffffff",
	backgroundColor: "rgba(0, 0, 0, 0.6)",
	backgroundBorderColor: "#ffffff",
	valueFontSize: 50,
	unitFontSize: 50,
	tickLabelFontSize: 20,
} as const;

/**
 * speed arc gauge (gpx2video SpeedArcShape): circular background, 300°
 * value arc (0 at 150° compass through 360+... mapping domain [0,100]
 * km/h onto 120°..420° sweep), ticks, needle, big value + unit text.
 */
const SPEED_SPRITE: GaugeSprite = {
	width: 512,
	height: 512,
	anchors: [{ part: "needle", x: 256, y: 256 }],
	layers: [
		{
			kind: "circle",
			cx: 256,
			cy: 256,
			r: 250,
			fill: GPX2VIDEO_THEME.backgroundColor,
			stroke: GPX2VIDEO_THEME.backgroundBorderColor,
			strokeWidth: 2,
		},
		{
			kind: "arc",
			cx: 256,
			cy: 256,
			r: 236,
			width: 20,
			startAngle: 210,
			endAngle: 510,
			fill: "rgba(255, 255, 255, 0.15)",
		},
		// Ticks every 10 units (domain 0..100): major at multiples of 10,
		// minor at 5s. Generated data, kept inline for determinism.
		...Array.from({ length: 21 }, (_, i) => i * 5).map((value) => {
			const angle = 210 + (300 * value) / 100;
			const major = value % 10 === 0;
			const outer = 226;
			const inner = major ? 206 : 214;
			const p1 = locateSprite(angle, outer);
			const p2 = locateSprite(angle, inner);
			return {
				kind: "path" as const,
				d: `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} L ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`,
				stroke: GPX2VIDEO_THEME.tickColor,
				strokeWidth: major ? 4 : 2,
				strokeLineCap: "round" as CanvasLineCap,
			};
		}),
		{
			kind: "needle",
			part: "needle",
			cx: 256,
			cy: 256,
			length: 210,
			baseWidth: 0.06,
			fill: GPX2VIDEO_THEME.needleColor,
		},
		{
			kind: "text",
			part: "value",
			x: 256,
			y: 320,
			fontSize: GPX2VIDEO_THEME.valueFontSize,
			fill: "#ffffff",
			anchor: "middle",
			fontWeight: 600,
			monospace: true,
		},
		{
			kind: "text",
			x: 256,
			y: 364,
			fontSize: 24,
			fill: "rgba(255,255,255,0.8)",
			anchor: "middle",
			text: "km/h",
		},
	],
};

function locateSprite(
	angle: number,
	radius: number,
	cx = 256,
	cy = 256,
): { x: number; y: number } {
	const rad = (angle * Math.PI) / 180;
	return { x: cx + radius * Math.sin(rad), y: cy - radius * Math.cos(rad) };
}

const COMPASS_SPRITE: GaugeSprite = {
	width: 512,
	height: 512,
	anchors: [{ part: "needle", x: 256, y: 256 }],
	layers: [
		{
			kind: "circle",
			cx: 256,
			cy: 256,
			r: 250,
			fill: GPX2VIDEO_THEME.backgroundColor,
			stroke: GPX2VIDEO_THEME.backgroundBorderColor,
			strokeWidth: 2,
		},
		...(["N", "E", "S", "W"] as const).map((label, i) => {
			const angle = i * 90;
			const p = locateSprite(angle, 218);
			return {
				kind: "text" as const,
				x: p.x,
				y: p.y,
				text: label,
				fontSize: 44,
				fill: "#ffffff",
				anchor: "middle" as const,
				fontWeight: 700,
			};
		}),
		...Array.from({ length: 12 }, (_, i) => {
			const angle = i * 30;
			const p1 = locateSprite(angle, 244);
			const p2 = locateSprite(angle, 228);
			return {
				kind: "path" as const,
				d: `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} L ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`,
				stroke: GPX2VIDEO_THEME.tickColor,
				strokeWidth: 3,
				strokeLineCap: "round" as CanvasLineCap,
			};
		}),
		{
			kind: "needle",
			part: "needle",
			cx: 256,
			cy: 256,
			length: 220,
			baseWidth: 0.055,
			fill: GPX2VIDEO_THEME.gaugeSecondaryColor,
		},
		{
			kind: "circle",
			cx: 256,
			cy: 256,
			r: 10,
			fill: "#ffffff",
		},
	],
};

const GRADE_SPRITE: GaugeSprite = {
	width: 512,
	anchors: [],
	height: 200,
	layers: [
		{
			kind: "rect",
			x: 16,
			y: 16,
			width: 480,
			height: 168,
			radius: 24,
			fill: GPX2VIDEO_THEME.backgroundColor,
			stroke: GPX2VIDEO_THEME.backgroundBorderColor,
			strokeWidth: 2,
		},
		// Track + fill bar centered on 0% grade at the middle.
		{
			kind: "rect",
			x: 40,
			y: 96,
			width: 432,
			height: 28,
			radius: 14,
			fill: "rgba(255,255,255,0.15)",
		},
		{
			kind: "rect",
			part: "bar",
			x: 256,
			y: 96,
			width: 216,
			height: 28,
			radius: 14,
			fill: GPX2VIDEO_THEME.gaugePrimaryColor,
		},
		{
			kind: "text",
			part: "value",
			x: 256,
			y: 60,
			fontSize: 64,
			fill: "#ffffff",
			anchor: "middle",
			fontWeight: 600,
			monospace: true,
		},
		{
			kind: "text",
			x: 256,
			y: 158,
			fontSize: 24,
			fill: "rgba(255,255,255,0.8)",
			anchor: "middle",
			text: "% grade",
		},
	],
};

const METRIC_BIG_SPRITE: GaugeSprite = {
	width: 420,
	height: 180,
	anchors: [],
	layers: [
		{
			kind: "rect",
			x: 12,
			y: 12,
			width: 396,
			height: 156,
			radius: 20,
			fill: GPX2VIDEO_THEME.backgroundColor,
			stroke: GPX2VIDEO_THEME.backgroundBorderColor,
			strokeWidth: 2,
		},
		{
			kind: "text",
			part: "value",
			x: 210,
			y: 92,
			fontSize: 88,
			fill: "#ffffff",
			anchor: "middle",
			fontWeight: 600,
			monospace: true,
		},
	],
};

export const GAUGE_CATALOG: Record<string, GaugeDefinition> = {
	"gauge-speed": {
		id: "gauge-speed",
		labelKey: "gauge.widget.speed",
		thumb: "/gauges/speed.svg",
		size: { width: 512, height: 512 },
		inputs: [SCALAR_VALUE_SLOT],
		sprite: SPEED_SPRITE,
		drivers: [
			{
				part: "value",
				kind: "text",
				input: "value",
				format: "number",
				dp: 0,
				convert: { from: "m/s", to: "auto:speed" },
				unitSuffix: true,
				displayUnit: "auto:speed",
			},
			{
				part: "needle",
				kind: "rotate",
				input: "value",
				// Canonical m/s -> km/h before domain mapping; 0..100 km/h
				// over the 300° gpx2video sweep (gap at bottom).
				convert: { from: "m/s", to: "auto:speed" },
				domain: [0, 100],
				range: [210, 510],
			},
		],
		defaultBindings: { value: "speed" },
	},
	"gauge-compass": {
		id: "gauge-compass",
		labelKey: "gauge.widget.compass",
		thumb: "/gauges/compass.svg",
		size: { width: 512, height: 512 },
		inputs: [SCALAR_VALUE_SLOT, DISCRETE_FIX_SLOT],
		sprite: COMPASS_SPRITE,
		drivers: [
			{
				part: "needle",
				kind: "rotate",
				input: "value",
				domain: [0, 360],
				range: [0, 360],
			},
			{
				part: "needle",
				kind: "visible",
				when: { input: "fix", equals: 1 },
			},
		],
		defaultBindings: { value: "heading", fix: "gps-fix" },
	},
	"gauge-grade": {
		id: "gauge-grade",
		labelKey: "gauge.widget.grade",
		thumb: "/gauges/grade.svg",
		size: { width: 512, height: 200 },
		inputs: [SCALAR_VALUE_SLOT],
		sprite: GRADE_SPRITE,
		drivers: [
			{
				part: "value",
				kind: "text",
				input: "value",
				format: "number",
				dp: 0,
			},
			{
				part: "bar",
				kind: "fill",
				input: "value",
				domain: [-20, 20],
				axis: "x",
			},
		],
		defaultBindings: { value: "gradient" },
	},
	"metric-big": {
		id: "metric-big",
		labelKey: "gauge.widget.metric-big",
		thumb: "/gauges/time.svg",
		size: { width: 420, height: 180 },
		inputs: [SCALAR_VALUE_SLOT],
		sprite: METRIC_BIG_SPRITE,
		drivers: [
			{
				part: "value",
				kind: "text",
				input: "value",
				format: "number",
				dp: 0,
				convert: { from: "m/s", to: "auto:speed" },
				unitSuffix: true,
				displayUnit: "auto:speed",
			},
		],
		defaultBindings: { value: "speed" },
	},
	"motion-attitude": {
		id: "motion-attitude",
		labelKey: "gauge.widget.motion-attitude",
		thumb: "/gauges/motion-attitude.svg",
		size: { width: 512, height: 512 },
		inputs: [],
		sprite: { width: 512, height: 512, layers: [], anchors: [] },
		drivers: [],
		props: Object.entries(DEFAULT_MOTION_ATTITUDE_PROPS).map(([id, value]) => ({
			id,
			labelKey: `gauge.motion.${id}`,
			kind: typeof value as GaugePropSpec["kind"],
			default: value,
		})),
		defaultBindings: {},
	},
	"motion-relative": {
		id: "motion-relative",
		labelKey: "gauge.widget.motion-relative",
		thumb: "/gauges/motion-attitude.svg",
		size: { width: 512, height: 512 },
		inputs: [],
		sprite: { width: 512, height: 512, layers: [], anchors: [] },
		drivers: [],
		props: Object.entries(DEFAULT_MOTION_ATTITUDE_PROPS).map(([id, value]) => ({
			id,
			labelKey: `gauge.motion.${id}`,
			kind: typeof value as GaugePropSpec["kind"],
			default: value,
		})),
		defaultBindings: {},
	},
	// NOTE: the datetime widget is intentionally NOT shipped yet: the
	// baseline `datetime` channel is all-NaN (GPMF timestamps are not
	// epoch time; absolute capture time needs a premium Frmi provider).
	// Re-add this entry when a real absolute-time channel exists.
};

/**
 * Load-time catalog validation (design §3.3 extension discipline):
 * drivers may only reference parts that exist in the sprite and inputs
 * that exist in the definition; datetime/text formats must match slot
 * kinds. Invalid definitions are rejected wholesale with a diagnostic
 * instead of rendering half-broken widgets.
 */
export function validateGaugeDefinition({
	definition,
}: {
	definition: GaugeDefinition;
}): string | null {
	const spriteParts = new Set<string>();
	for (const layer of definition.sprite.layers) {
		if ("part" in layer && layer.part) {
			spriteParts.add(layer.part);
		}
	}
	for (const anchor of definition.sprite.anchors) {
		spriteParts.add(anchor.part);
	}
	const inputIds = new Set(definition.inputs.map((input) => input.id));
	for (const driver of definition.drivers) {
		if (!spriteParts.has(driver.part)) {
			return `driver part "${driver.part}" not found in sprite of "${definition.id}"`;
		}
		const input = driver.kind === "visible" ? driver.when.input : driver.input;
		if (!inputIds.has(input)) {
			return `driver input "${input}" not found in inputs of "${definition.id}"`;
		}
		if (driver.kind === "fill" && driver.axis === "y") {
			// The renderer clips fills along x only; reject instead of
			// silently drawing a wrong-orientation bar.
			return `fill driver axis "y" is not implemented in "${definition.id}"`;
		}
		if ("convert" in driver && driver.convert) {
			const { from, to } = driver.convert;
			if (from === to) {
				return `driver convert ${from}->${to} is a no-op in "${definition.id}"`;
			}
			// `auto:<quantity>` targets resolve per unit system at runtime
			// and must map for BOTH systems; concrete pairs must exist in
			// the conversion table.
			if (to.startsWith("auto:")) {
				const quantity = to.slice("auto:".length);
				if (
					!UNIT_SYSTEM_TARGETS.metric[quantity] ||
					!UNIT_SYSTEM_TARGETS.imperial[quantity]
				) {
					return `driver convert auto target "${to}" has no unit-system mapping in "${definition.id}"`;
				}
			} else {
				const known =
					(from === "°C" && to === "°F") ||
					(from === "°F" && to === "°C") ||
					hasLinearConversion({ from, to });
				if (!known) {
					return `driver convert ${from}->${to} has no conversion in "${definition.id}"`;
				}
			}
		}
	}
	for (const [slot, channelId] of Object.entries(definition.defaultBindings)) {
		if (!inputIds.has(slot)) {
			return `default binding slot "${slot}" not found in inputs of "${definition.id}"`;
		}
		if (typeof channelId !== "string" || channelId.length === 0) {
			return `default binding for slot "${slot}" must be a channel id`;
		}
	}
	return null;
}
export function getGaugeDefinition({
	gaugeId,
}: {
	gaugeId: string;
}): GaugeDefinition | undefined {
	return GAUGE_CATALOG[gaugeId];
}

/** Register default catalog definitions, validating each. */
export function registerDefaultGauges(): void {
	for (const definition of Object.values(GAUGE_CATALOG)) {
		const error = validateGaugeDefinition({ definition });
		if (error) {
			throw new Error(error);
		}
	}
}
