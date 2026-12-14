import type { PluginParamDefinition } from "@rimecut/api";
import { getActiveGyroMethodCatalog } from "./method-catalog";
export const stabilizationParams: PluginParamDefinition[] = [
	{
		key: "gyro.enabled",
		type: "boolean",
		default: false,
		label: "plugin.gyro-stabilizer.params.enabled",
	},
	{
		key: "gyro.fusionMethod",
		type: "select",
		default: "gyro",
		options: [],
		label: "plugin.gyro-stabilizer.params.fusion_method",
	},
	{
		key: "gyro.gravityAssist",
		type: "boolean",
		default: true,
		label: "plugin.gyro-stabilizer.params.gravity_assist",
	},
	{
		key: "gyro.smoothingMethod",
		type: "select",
		default: "frameIir",
		options: [],
		label: "plugin.gyro-stabilizer.params.smoothing_method",
	},

	{
		key: "gyro.fixedView",
		type: "boolean",
		default: false,
		label: "plugin.gyro-stabilizer.field.fixed_view",
	},
	{
		key: "gyro.smoothness",
		type: "number",
		default: 1.0,
		min: 0.001,
		max: 1.0,
		step: 0.001,
		label: "plugin.gyro-stabilizer.params.smoothness",
		keyframable: true,
	},
	{
		key: "gyro.perAxis",
		type: "boolean",
		default: false,
		label: "plugin.gyro-stabilizer.params.per_axis",
	},
	{
		key: "gyro.smoothnessPitch",
		type: "number",
		default: 0.5,
		min: 0.001,
		max: 1.0,
		step: 0.001,
		label: "plugin.gyro-stabilizer.params.smoothness_pitch",
		keyframable: true,
	},
	{
		key: "gyro.smoothnessYaw",
		type: "number",
		default: 0.5,
		min: 0.001,
		max: 1.0,
		step: 0.001,
		label: "plugin.gyro-stabilizer.params.smoothness_yaw",
		keyframable: true,
	},
	{
		key: "gyro.smoothnessRoll",
		type: "number",
		default: 0.5,
		min: 0.001,
		max: 1.0,
		step: 0.001,
		label: "plugin.gyro-stabilizer.params.smoothness_roll",
		keyframable: true,
	},
	{
		key: "gyro.horizonLock",
		type: "number",
		default: 100,
		min: 0,
		max: 100,
		step: 1,
		label: "plugin.gyro-stabilizer.params.horizon_lock",
	},
	{
		key: "gyro.horizonRoll",
		type: "number",
		default: 0,
		min: -180,
		max: 180,
		step: 0.1,
		label: "plugin.gyro-stabilizer.params.horizon_roll",
	},
	{
		key: "gyro.fixedRoll",
		type: "number",
		default: 0,
		min: -180,
		max: 180,
		step: 0.1,
		label: "plugin.gyro-stabilizer.params.fixed_roll",
	},
	{
		key: "gyro.fixedPitch",
		type: "number",
		default: 0,
		min: -90,
		max: 90,
		step: 0.1,
		label: "plugin.gyro-stabilizer.params.fixed_pitch",
	},
	{
		key: "gyro.fixedYaw",
		type: "number",
		default: 0,
		min: -180,
		max: 180,
		step: 0.1,
		label: "plugin.gyro-stabilizer.params.fixed_yaw",
	},
	{
		key: "gyro.fov",
		type: "number",
		default: 1.0,
		min: 0.1,
		max: 1.0,
		step: 0.01,
		label: "plugin.gyro-stabilizer.params.fov",
		keyframable: true,
	},
	{
		key: "gyro.lensCorrectionAmount",
		type: "number",
		default: 1.0,
		min: 0,
		max: 1.0,
		step: 0.01,
		label: "plugin.gyro-stabilizer.params.lens_correction_amount",
		keyframable: true,
	},
	{
		key: "gyro.syncOffset",
		type: "number",
		default: 0,
		min: -5000,
		max: 5000,
		step: 0.1,
		label: "plugin.gyro-stabilizer.params.sync_offset",
	},
	{
		key: "gyro.syncDriftPpm",
		type: "number",
		default: 0,
		min: -20_000,
		max: 20_000,
		step: 1,
		label: "plugin.gyro-stabilizer.params.sync_drift",
	},
	{
		key: "gyro.dumpDebug",
		type: "boolean",
		default: false,
		label: "plugin.gyro-stabilizer.params.dump_debug",
	},
	{
		key: "gyro.rollingShutterEnabled",
		type: "boolean",
		default: true,
		label: "plugin.gyro-stabilizer.params.rolling_shutter_enabled",
	},
	{
		key: "gyro.frameReadoutTime",
		type: "number",
		default: -1,
		min: -1,
		max: 100,
		step: 0.01,
		label: "plugin.gyro-stabilizer.params.frame_readout_time",
	},
	{
		key: "gyro.frameReadoutDirection",
		type: "select",
		default: "auto",
		options: [
			{ value: "auto", label: "plugin.gyro-stabilizer.readout.auto" },
			{
				value: "top-to-bottom",
				label: "plugin.gyro-stabilizer.readout.top_to_bottom",
			},
			{
				value: "bottom-to-top",
				label: "plugin.gyro-stabilizer.readout.bottom_to_top",
			},
			{
				value: "left-to-right",
				label: "plugin.gyro-stabilizer.readout.left_to_right",
			},
			{
				value: "right-to-left",
				label: "plugin.gyro-stabilizer.readout.right_to_left",
			},
		],
		label: "plugin.gyro-stabilizer.params.frame_readout_direction",
	},
	{
		key: "gyro.mode",
		type: "select",
		default: "offline",
		options: [],
		label: "plugin.gyro-stabilizer.field.mode",
	},
	{
		key: "gyro.onlineFusionMethod",
		type: "select",
		default: "",
		options: [],
		label: "plugin.gyro-stabilizer.params.fusion_method",
	},
	{
		key: "gyro.onlineSmoothingMethod",
		type: "select",
		default: "",
		options: [],
		label: "plugin.gyro-stabilizer.params.smoothing_method",
	},
	{
		key: "gyro.onlineGravityAssist",
		type: "boolean",
		default: true,
		label: "plugin.gyro-stabilizer.params.gravity_assist",
	},
	{
		key: "gyro.onlineSmoothness",
		type: "number",
		default: 0.5,
		min: 0.001,
		max: 1,
		step: 0.001,
		label: "plugin.gyro-stabilizer.params.smoothness",
	},
	{
		key: "gyro.onlineHorizonLock",
		type: "number",
		default: 100,
		min: 0,
		max: 100,
		step: 1,
		label: "plugin.gyro-stabilizer.params.horizon_lock",
	},
	{
		key: "gyro.onlineHorizonRoll",
		type: "number",
		default: 0,
		min: -180,
		max: 180,
		step: 0.1,
		label: "plugin.gyro-stabilizer.params.horizon_roll",
	},
	{
		key: "gyro.onlineSyncOffset",
		type: "number",
		default: 0,
		min: -5000,
		max: 5000,
		step: 0.1,
		label: "plugin.gyro-stabilizer.params.sync_offset",
	},
	{
		key: "gyro.liveviewLimitPitch",
		type: "number",
		default: 5,
		min: 0.5,
		max: 45,
		step: 0.5,
		label: "plugin.gyro-stabilizer.params.liveview_limit_pitch",
	},
	{
		key: "gyro.liveviewLimitYaw",
		type: "number",
		default: 5,
		min: 0.5,
		max: 45,
		step: 0.5,
		label: "plugin.gyro-stabilizer.params.liveview_limit_yaw",
	},
	{
		key: "gyro.liveviewLimitRoll",
		type: "number",
		default: 3,
		min: 0.5,
		max: 45,
		step: 0.5,
		label: "plugin.gyro-stabilizer.params.liveview_limit_roll",
	},
];

export function buildStabilizationParams(): PluginParamDefinition[] {
	const catalog = getActiveGyroMethodCatalog();
	const hasCausalModes = catalog.modes.some((mode) => mode !== "offline");
	return stabilizationParams
		.filter((param) => hasCausalModes || !isCausalParameter(param.key))
		.map((param) => {
			if (param.key === "gyro.mode") {
				return {
					...param,
					default: catalog.defaults.mode,
					options: catalog.modes.map((mode) => ({
						value: mode,
						label: `plugin.gyro-stabilizer.mode.${mode.replace("-", "_")}`,
					})),
				};
			}
			const causal = param.key.startsWith("gyro.online");
			if (
				param.key === "gyro.fusionMethod" ||
				param.key === "gyro.onlineFusionMethod"
			) {
				const mode = causal ? "online" : "offline";
				const methods = catalog.fusion.filter((method) =>
					method.modes.includes(mode),
				);
				const defaultId =
					catalog.defaults.byMode?.[mode]?.fusion ?? catalog.defaults.fusion;
				return {
					...param,
					default: methods.some(({ id }) => id === defaultId)
						? defaultId
						: (methods[0]?.id ?? defaultId),
					options: methods.map(({ id, label }) => ({ value: id, label })),
				};
			}
			if (
				param.key === "gyro.smoothingMethod" ||
				param.key === "gyro.onlineSmoothingMethod"
			) {
				const mode = causal ? "online" : "offline";
				const methods = catalog.smoothing.filter((method) =>
					method.modes.includes(mode),
				);
				const defaultId =
					catalog.defaults.byMode?.[mode]?.smoothing ??
					catalog.defaults.smoothing;
				return {
					...param,
					default: methods.some(({ id }) => id === defaultId)
						? defaultId
						: (methods[0]?.id ?? defaultId),
					options: methods.map(({ id, label }) => ({ value: id, label })),
				};
			}
			return param;
		});
}

function isCausalParameter(key: string): boolean {
	return (
		key === "gyro.mode" ||
		key.startsWith("gyro.online") ||
		key.startsWith("gyro.liveviewLimit")
	);
}
