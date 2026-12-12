import type { GaugeChannel } from "@rimecut/media-telemetry";
import type { ElementAnimations } from "@/lib/animation/types";
import type { MovementRange } from "@rimecut/api/shared";
import type { ParamValues } from "@/lib/params";
import { resolveMovementParam } from "@/lib/movement/evaluator";

/**
 * Movement/animation/params snapshot of the source element a B-source
 * gauge reads. Pure data: workers rebuild view channels from this
 * without transferring closures (design doc §7).
 */
export interface GaugeMovementContext {
	movements?: readonly MovementRange[];
	animations?: ElementAnimations;
	params: ParamValues;
}

/** Built-in fallbacks mirroring panorama defaults (fov 60°, others 0°). */
export const VIEW_CHANNEL_DEFAULTS = {
	pan: 0,
	tilt: 0,
	roll: 0,
	fov: 60,
} as const;

const VIEW_CHANNEL_SPECS: Record<
	"view-pan" | "view-tilt" | "view-roll" | "view-fov",
	{ propertyPath: string; fallbackKey: keyof typeof VIEW_CHANNEL_DEFAULTS }
> = {
	"view-pan": { propertyPath: "panorama.pan", fallbackKey: "pan" },
	"view-tilt": { propertyPath: "panorama.tilt", fallbackKey: "tilt" },
	"view-roll": { propertyPath: "panorama.roll", fallbackKey: "roll" },
	"view-fov": { propertyPath: "panorama.fov", fallbackKey: "fov" },
};

/**
 * Build the four B-source view-* channels (design doc §3.1). Values are
 * evaluated live from the movement evaluator in the timeline domain:
 * `evaluate(timelineTicks)` never passes through source trim/retime
 * mapping. Non-panorama sources fall back to params or built-in defaults,
 * so the closure always returns a number (never throws).
 */
export function buildViewChannels(
	context: GaugeMovementContext,
): GaugeChannel[] {
	return (
		Object.keys(VIEW_CHANNEL_SPECS) as Array<keyof typeof VIEW_CHANNEL_SPECS>
	).map((id) => {
		const spec = VIEW_CHANNEL_SPECS[id];
		const paramFallback = context.params[spec.propertyPath];
		const fallbackValue =
			typeof paramFallback === "number"
				? paramFallback
				: VIEW_CHANNEL_DEFAULTS[spec.fallbackKey];
		return {
			id,
			kind: "scalar",
			source: "movement",
			labelKey: `gauge.channel.${id}`,
			unit: "deg",
			evaluate: (timelineTicks: number) =>
				resolveMovementParam({
					movements: context.movements,
					animations: context.animations,
					propertyPath: spec.propertyPath,
					localTime: timelineTicks,
					fallbackValue,
				}),
		};
	});
}
