import type { CapabilityLookup, PluginParamDefinition } from "@rimecut/api";
import { getTrackingCapabilityMenuOptions } from "./capability-method";

export const trackingElementParams: PluginParamDefinition[] = [
	// ── Marker/Region storage (non-keyframable, serialized as JSON arrays) ──
	{
		key: "tracking.markers",
		type: "number",
		default: 0,
		label: "plugin.tracking.params.marker_count",
		keyframable: false,
	},
	{
		key: "tracking.regions",
		type: "number",
		default: 0,
		label: "plugin.tracking.params.region_count",
		keyframable: false,
	},
	// ── Algorithm selection ──
	{
		key: "tracking.model",
		type: "select",
		default: "lk",
		label: "plugin.tracking.params.model",
		keyframable: false,
		options: [],
	},
	// ── Tracking settings ──
	{
		key: "tracking.direction",
		type: "select",
		default: "forward",
		label: "plugin.tracking.params.direction",
		keyframable: false,
		options: [
			{ value: "forward", label: "plugin.tracking.direction.forward" },
			{ value: "backward", label: "plugin.tracking.direction.backward" },
			{ value: "both", label: "plugin.tracking.direction.both" },
		],
	},
	{
		key: "tracking.confidenceThreshold",
		type: "number",
		default: 0.5,
		label: "plugin.tracking.params.confidence_threshold",
		min: 0,
		max: 1,
		step: 0.01,
		keyframable: false,
	},
	// ── Apply mode ──
	{
		key: "tracking.applyMode",
		type: "select",
		default: "position",
		label: "plugin.tracking.params.apply_mode",
		keyframable: false,
		options: [
			{ value: "position", label: "plugin.tracking.apply_mode.position" },
			{ value: "scale", label: "plugin.tracking.apply_mode.scale" },
			{ value: "rotation", label: "plugin.tracking.apply_mode.rotation" },
			{ value: "all", label: "plugin.tracking.apply_mode.all" },
		],
	},
	// ── Tracking results — keyframable, can drive other element transforms ──
	{
		key: "tracking.result.x",
		type: "number",
		default: 0,
		label: "plugin.tracking.params.result_x",
		min: -10000,
		max: 10000,
		step: 0.001,
		keyframable: true,
	},
	{
		key: "tracking.result.y",
		type: "number",
		default: 0,
		label: "plugin.tracking.params.result_y",
		min: -10000,
		max: 10000,
		step: 0.001,
		keyframable: true,
	},
	{
		key: "tracking.result.scale",
		type: "number",
		default: 1,
		label: "plugin.tracking.params.result_scale",
		min: 0.01,
		max: 100,
		step: 0.001,
		keyframable: true,
	},
	{
		key: "tracking.result.rotation",
		type: "number",
		default: 0,
		label: "plugin.tracking.params.result_rotation",
		min: -360,
		max: 360,
		step: 0.01,
		keyframable: true,
	},
];

export function buildTrackingElementParams(
	capabilities?: CapabilityLookup,
): PluginParamDefinition[] {
	const menuOptions = capabilities
		? getTrackingCapabilityMenuOptions(capabilities)
		: [];
	return trackingElementParams.map((param) =>
		param.key === "tracking.model"
			? {
					...param,
					options: menuOptions.map(({ algorithmId, label }) => ({
						value: algorithmId,
						label,
					})),
				}
			: param,
	);
}
