import type { GaugeChannel } from "@rimecut/media-telemetry";
import { sampleChannel } from "@rimecut/media-telemetry";

/**
 * Gauge driver engine (design doc §3.3/§4.3): pure functions mapping
 * "input-slot values at time t" to part visual states. The catalog
 * carries data only — no draw code — and this module is the single
 * source of drawing knowledge. Deterministic: same inputs, same states,
 * so preview and export frames agree bit-for-bit.
 */

/** Values per input slot id at the sampled instant. */
export type DriverInputValues = Record<string, number | undefined>;

/**
 * Declarative part driver rules. v1 implements text/rotate/visible/fill;
 * color/opacity/polyline are catalog-level future kinds and load-time
 * validation rejects them until the engine implements them.
 */
export type PartDriver =
	| {
			part: string;
			kind: "text";
			input: string;
			format: "number" | "datetime";
			/** Decimal places for number format. */
			dp?: number;
			/** Convert canonical input unit to display unit before formatting. */
			convert?: { from: string; to: string };
			/** Append the display unit after the value. */
			unitSuffix?: boolean;
			displayUnit?: string;
	  }
	| {
			part: string;
			kind: "rotate";
			input: string;
			/** Convert canonical input unit before domain mapping. */
			convert?: { from: string; to: string };
			domain: [number, number];
			range: [number, number];
	  }
	| {
			part: string;
			kind: "visible";
			when: { input: string; equals: number };
	  }
	| {
			part: string;
			kind: "fill";
			input: string;
			domain: [number, number];
			axis: "x" | "y";
	  };

/** Visual state of one part for one frame. */
export interface PartState {
	part: string;
	/** text driver: rendered string ("--" on gaps). */
	text?: string;
	/** rotate driver: absolute angle in degrees around the part anchor. */
	rotationDeg?: number;
	/** visible driver; defaults to true when no visible driver targets it. */
	visible?: boolean;
	/** fill driver: clamped ratio [0, 1] along the axis. */
	fill?: number;
}

/** Placeholder for gaps, matching gpx2video's no-value convention. */
const NO_VALUE_TEXT = "--";

function isGap(value: number | undefined): boolean {
	return value === undefined || Number.isNaN(value);
}

function toFixedMinimal(value: number, dp: number): string {
	const fixed = value.toFixed(dp);
	if (dp === 0) {
		return fixed;
	}
	// Trim trailing zeros but keep at least the integer part ("5.0" stays
	// "5" only when dp was not requested explicitly... design says dp is a
	// contract, so keep the requested precision verbatim).
	return fixed;
}

/**
 * Map a value from one domain to a range ratio, clamped to [0, 1].
 * Inverted domains work (min > max is a valid reflection).
 */
function normalizedRatio({
	value,
	domain,
}: {
	value: number;
	domain: [number, number];
}): number {
	const [min, max] = domain;
	const span = max - min;
	if (span === 0) {
		return 0;
	}
	const raw = (value - min) / span;
	return Math.min(1, Math.max(0, raw));
}

/**
 * Fixed-format UTC datetime "YYYY-MM-DD hh:mm:ss" via table lookup —
 * deliberately no `Intl` (worker/main-thread locale divergence is the
 * top preview-vs-export mismatch source, design §4.4).
 */
export function formatGaugeDateTime(epochMs: number): string {
	const date = new Date(epochMs);
	if (Number.isNaN(date.getTime())) {
		return NO_VALUE_TEXT;
	}
	const y = date.getUTCFullYear();
	const mo = date.getUTCMonth() + 1;
	const d = date.getUTCDate();
	const h = date.getUTCHours();
	const mi = date.getUTCMinutes();
	const s = date.getUTCSeconds();
	const pad2 = (n: number) => String(n).padStart(2, "0");
	return `${y}-${pad2(mo)}-${pad2(d)} ${pad2(h)}:${pad2(mi)}:${pad2(s)}`;
}

/** Conversion table for canonical -> display units (design §8). */
const UNIT_CONVERSIONS: Record<string, number> = {
	"m/s>km/h": 3.6,
	"m/s>mph": 2.2369362920544,
	"km/h>m/s": 1 / 3.6,
	"km/h>mph": 0.62137119223733,
	"mph>m/s": 1 / 2.2369362920544,
	"mph>km/h": 1.609344,
	"m>ft": 3.2808398950131,
	"ft>m": 1 / 3.2808398950131,
	"W>kW": 1 / 1000,
	"kW>W": 1000,
};

/** Whether a linear (non-affine) conversion exists between two units. */
export function hasLinearConversion({
	from,
	to,
}: {
	from: string;
	to: string;
}): boolean {
	return UNIT_CONVERSIONS[`${from}>${to}`] !== undefined;
}

/**
 * Convert between canonical and display units. Same-unit is identity.
 * Unknown pairs throw — the catalog validator rejects definitions with
 * unlisted conversions, so reaching this at runtime is a catalog bug,
 * not a data condition to silently absorb.
 */
export function convertUnit({
	value,
	from,
	to,
}: {
	value: number;
	from: string;
	to: string;
}): number {
	if (from === to) {
		return value;
	}
	switch (`${from}>${to}`) {
		case "°C>°F":
			return (value * 9) / 5 + 32;
		case "°F>°C":
			return ((value - 32) * 5) / 9;
		default: {
			const factor = UNIT_CONVERSIONS[`${from}>${to}`];
			if (factor === undefined) {
				throw new Error(`unknown unit conversion: ${from} -> ${to}`);
			}
			return value * factor;
		}
	}
}

/**
 * Evaluate one driver against the sampled input values (design §3.3
 * semantics):
 *   - text: NaN/unbound -> "--";
 *   - rotate/fill: NaN holds the previous frame's state;
 *   - visible: NaN/unbound -> false;
 *   - numeric maps clamp out-of-domain values.
 */
export function applyDriver({
	driver,
	values,
	previous,
}: {
	driver: PartDriver;
	values: DriverInputValues;
	previous?: PartState;
}): PartState {
	switch (driver.kind) {
		case "text": {
			const value = values[driver.input];
			if (isGap(value)) {
				return { part: driver.part, text: NO_VALUE_TEXT };
			}
			if (driver.format === "datetime") {
				return {
					part: driver.part,
					text: formatGaugeDateTime(value as number),
				};
			}
			const converted =
				driver.convert && driver.convert.from !== driver.convert.to
					? convertUnit({ value: value as number, ...driver.convert })
					: (value as number);
			const dp = driver.dp ?? 0;
			const body = toFixedMinimal(converted, dp);
			const text = driver.unitSuffix
				? `${body} ${driver.displayUnit ?? ""}`.trim()
				: body;
			return { part: driver.part, text };
		}
		case "rotate": {
			const raw = values[driver.input];
			if (isGap(raw)) {
				const held = previous?.rotationDeg;
				return {
					part: driver.part,
					...(held !== undefined ? { rotationDeg: held } : {}),
				};
			}
			const value =
				driver.convert && driver.convert.from !== driver.convert.to
					? convertUnit({ value: raw as number, ...driver.convert })
					: (raw as number);
			const [min, max] = driver.domain;
			const [rMin, rMax] = driver.range;
			const ratio = normalizedRatio({
				value: value as number,
				domain: [min, max],
			});
			return {
				part: driver.part,
				rotationDeg: rMin + (rMax - rMin) * ratio,
			};
		}
		case "visible": {
			const value = values[driver.when.input];
			return {
				part: driver.part,
				visible: !isGap(value) && value === driver.when.equals,
			};
		}
		case "fill": {
			const value = values[driver.input];
			if (isGap(value)) {
				const held = previous?.fill;
				return {
					part: driver.part,
					...(held !== undefined ? { fill: held } : {}),
				};
			}
			return {
				part: driver.part,
				fill: normalizedRatio({
					value: value as number,
					domain: driver.domain,
				}),
			};
		}
	}
}

/**
 * Sample the gauge's bound channels into per-slot values: A channels by
 * table lookup at the source-media time, B channels by live evaluation
 * at the timeline ticks (design §4.2 dual time domains never mix).
 */
export function resolveDriverInputs({
	bindings,
	channels,
	sourceTimeSec,
	timelineTicks,
}: {
	bindings: Record<string, string>;
	channels: readonly GaugeChannel[];
	sourceTimeSec: number | null;
	timelineTicks: number;
}): DriverInputValues {
	const byId: Record<string, GaugeChannel> = {};
	for (const channel of channels) {
		byId[channel.id] = channel;
	}
	const values: DriverInputValues = {};
	for (const [slot, channelId] of Object.entries(bindings)) {
		const channel = byId[channelId];
		if (!channel) {
			continue;
		}
		if (channel.source === "movement") {
			values[slot] = channel.evaluate?.(timelineTicks) ?? Number.NaN;
			continue;
		}
		if (sourceTimeSec === null) {
			values[slot] = Number.NaN;
			continue;
		}
		values[slot] = sampleChannel({ channel, timeSec: sourceTimeSec });
	}
	return values;
}

/**
 * Unit-system-aware display target: catalog drivers convert canonical
 * units to whatever the element's unitSystem selects.
 */
export type UnitSystem = "metric" | "imperial";

export const UNIT_SYSTEM_TARGETS: Record<UnitSystem, Record<string, string>> = {
	metric: { speed: "km/h", distance: "m", temperature: "°C" },
	imperial: { speed: "mph", distance: "ft", temperature: "°F" },
};

/** Resolve a `convert.to` value that may be unit-system-conditional. */
function resolveConvertTarget(to: string, unitSystem: UnitSystem): string {
	if (!to.startsWith("auto:")) return to;
	const quantity = to.slice("auto:".length);
	return UNIT_SYSTEM_TARGETS[unitSystem][quantity] ?? to;
}

/**
 * Apply all drivers of a definition and merge states per part: several
 * drivers may target one part (compass needle = rotate + visible), and
 * the sprite renderer consumes one state per part. Order = catalog
 * order; later drivers' fields win on conflict.
 */
export function applyDrivers({
	drivers,
	values,
	previous,
	unitSystem = "metric",
}: {
	drivers: readonly PartDriver[];
	values: DriverInputValues;
	previous?: readonly PartState[];
	/** Element unit system; resolves `auto:*` convert targets. */
	unitSystem?: UnitSystem;
}): PartState[] {
	const previousByPart: Record<string, PartState | undefined> = {};
	for (const state of previous ?? []) {
		previousByPart[state.part] = state;
	}
	const mergedByPart = new Map<string, PartState>();
	for (const driver of drivers) {
		const convert =
			"convert" in driver && driver.convert
				? {
						from: driver.convert.from,
						to: resolveConvertTarget(driver.convert.to, unitSystem),
					}
				: undefined;
		const displayUnit =
			"displayUnit" in driver && driver.displayUnit
				? resolveConvertTarget(driver.displayUnit, unitSystem)
				: undefined;
		const effectiveDriver =
			convert || displayUnit
				? {
						...driver,
						...(convert ? { convert } : {}),
						...(displayUnit ? { displayUnit } : {}),
					}
				: driver;
		const state = applyDriver({
			driver: effectiveDriver,
			values,
			previous: previousByPart[driver.part],
		});
		const existing = mergedByPart.get(driver.part);
		mergedByPart.set(driver.part, existing ? { ...existing, ...state } : state);
	}
	return Array.from(mergedByPart.values());
}
