import { gyroModeParamKeys } from "./mode-param-keys";
import type {
	PluginAgentSkill,
	PluginToolFactory,
	PluginToolResult,
} from "@rimecut/api";
import {
	getActiveGyroMethodCatalog,
	resolveAvailableGyroSelection,
	transitionGyroMethodSelection,
} from "./method-catalog";

// 鈹€鈹€ Helpers 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

function clamp(v: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, v));
}

// 鈹€鈹€ Tool Factories 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

const setStabilization: PluginToolFactory = {
	name: "set_stabilization",
	hostUndoable: true,
	annotations: {
		readOnly: false,
		destructive: false,
		idempotent: false,
		requiresApproval: false,
		executionMode: "serial",
	},
	description:
		"Enable/disable gyro stabilization and configure the methods advertised by the active provider. " +
		"The Public provider exposes Gyro Only fusion and Plain, Default, and Adaptive Pano smoothing. " +
		"All fields optional except elementId 鈥?only provided fields are updated.",
	parameters: {
		type: "object",
		properties: {
			elementId: { type: "string", description: "Target element ID" },
			enabled: { type: "boolean", description: "Enable/disable stabilization" },
			fusionMethod: {
				type: "string",
				enum: [],
				description:
					"IMU fusion algorithm; ESKF is causal and suitable for online use",
			},
			gravityAssist: {
				type: "boolean",
				description:
					"Enable confidence-gated accelerometer updates for Madgwick, Mahony, ESKF, and Complementary",
			},
			smoothingMethod: {
				type: "string",
				enum: [],
				description: "Smoothing algorithm",
			},
			smoothness: {
				type: "number",
				description: "Overall smoothness (0.001鈥?.0)",
			},
			perAxis: {
				type: "boolean",
				description: "Enable per-axis smoothness control",
			},
			smoothnessPitch: {
				type: "number",
				description: "Pitch smoothness (0.001鈥?.0)",
			},
			smoothnessYaw: {
				type: "number",
				description: "Yaw smoothness (0.001鈥?.0)",
			},
			smoothnessRoll: {
				type: "number",
				description: "Roll smoothness (0.001鈥?.0)",
			},
			horizonLock: {
				type: "number",
				description: "Horizon lock amount 0鈥?00%",
			},
			horizonRoll: {
				type: "number",
				description: "Horizon roll offset (-180鈥?80掳)",
			},
			fixedRoll: {
				type: "number",
				description: "Fixed roll angle (-180鈥?80掳)",
			},
			fixedPitch: {
				type: "number",
				description: "Fixed pitch angle (-90鈥?0掳)",
			},
			fixedYaw: {
				type: "number",
				description: "Fixed yaw angle (-180鈥?80掳)",
			},
			fov: { type: "number", description: "Output FOV scale (0.1鈥?.0)" },
			lensCorrectionAmount: {
				type: "number",
				description: "Lens correction (0鈥?.0)",
			},
			rollingShutterEnabled: {
				type: "boolean",
				description:
					"Enable rolling-shutter correction when readout time is positive",
			},
			frameReadoutTime: {
				type: "number",
				description: "Frame sensor readout duration in milliseconds (0鈥?00)",
			},
			frameReadoutDirection: {
				type: "string",
				enum: [
					"auto",
					"top-to-bottom",
					"bottom-to-top",
					"left-to-right",
					"right-to-left",
				],
				description: "Sensor readout direction; auto uses detected metadata",
			},
			syncOffset: {
				type: "number",
				description:
					"Residual correction in ms after restoring the source IMU time origin (-5000鈥?000)",
			},
			dumpDebug: {
				type: "boolean",
				description: "Dump debug CSV on next engine init",
			},
		},
		required: ["elementId"],
	},
	async execute(args, host): Promise<PluginToolResult> {
		const resolved = host.resolveElement(args.elementId as string);
		if (!resolved) {
			return {
				success: false,
				message: `Element not found: ${args.elementId}`,
			};
		}

		// Check for gyro data
		const asset = host.getMediaAsset(resolved.element.id);
		if (!asset?.gyro) {
			return {
				success: false,
				message:
					"This element has no gyro data. Stabilization requires embedded gyro metadata.",
			};
		}

		const catalog = getActiveGyroMethodCatalog(asset);
		const params = resolved.element.params;
		const mode = params["gyro.mode"] ?? catalog.defaults.mode;
		const modeKeys = gyroModeParamKeys(mode);
		const fusionKey = modeKeys.fusion;
		const smoothingKey = modeKeys.smoothing;
		const paramUpdates: Record<string, unknown> = {};
		const changes: string[] = [];

		const numField = (
			argKey: string,
			paramKey: string,
			label: string,
			min: number,
			max: number,
			suffix = "",
		) => {
			if (args[argKey] !== undefined) {
				const v = clamp(args[argKey] as number, min, max);
				paramUpdates[paramKey] = v;
				changes.push(`${label}=${v}${suffix}`);
			}
		};

		if (args.enabled !== undefined) {
			paramUpdates["gyro.enabled"] = args.enabled;
			changes.push(args.enabled ? "enabled" : "disabled");
		}
		if (args.fusionMethod !== undefined || args.smoothingMethod !== undefined) {
			const current = resolveAvailableGyroSelection(
				{
					mode,
					fusion: params[fusionKey],
					smoothing: params[smoothingKey],
					panoramic: !!asset.panoramic,
				},
				asset,
			);
			const defaults = catalog.defaults.byMode?.[current.mode];
			const next =
				args.fusionMethod !== undefined && args.smoothingMethod !== undefined
					? resolveAvailableGyroSelection(
							{
								mode,
								fusion: args.fusionMethod,
								smoothing: args.smoothingMethod,
								panoramic: !!asset.panoramic,
							},
							asset,
						)
					: transitionGyroMethodSelection(
							{
								currentFusion: current.fusion,
								currentSmoothing: current.smoothing,
								targetField:
									args.fusionMethod !== undefined ? "fusion" : "smoothing",
								nextValue: (args.fusionMethod ??
									args.smoothingMethod) as string,
								defaultFusion: defaults?.fusion ?? catalog.defaults.fusion,
								defaultSmoothing: asset.panoramic
									? (defaults?.panoramaSmoothing ??
										catalog.defaults.panoramaSmoothing)
									: (defaults?.smoothing ?? catalog.defaults.smoothing),
							},
							catalog,
						);
			paramUpdates[fusionKey] = next.fusion;
			paramUpdates[smoothingKey] = next.smoothing;
			changes.push(`fusion=${next.fusion}`, `method=${next.smoothing}`);
		}
		if (args.gravityAssist !== undefined) {
			paramUpdates[modeKeys.gravity] = args.gravityAssist;
			changes.push(`gravityAssist=${args.gravityAssist}`);
		}
		if (args.perAxis !== undefined) {
			paramUpdates["gyro.perAxis"] = args.perAxis;
			changes.push(`perAxis=${args.perAxis}`);
		}
		if (args.dumpDebug !== undefined) {
			paramUpdates["gyro.dumpDebug"] = args.dumpDebug;
			changes.push(`dumpDebug=${args.dumpDebug}`);
		}
		if (args.rollingShutterEnabled !== undefined) {
			paramUpdates["gyro.rollingShutterEnabled"] = args.rollingShutterEnabled;
			changes.push(`rollingShutter=${args.rollingShutterEnabled}`);
		}
		if (args.frameReadoutDirection !== undefined) {
			paramUpdates["gyro.frameReadoutDirection"] = args.frameReadoutDirection;
			changes.push(`readoutDirection=${args.frameReadoutDirection}`);
		}

		numField("smoothness", modeKeys.smoothness, "smoothness", 0.001, 1.0);
		numField("smoothnessPitch", "gyro.smoothnessPitch", "pitch", 0.001, 1.0);
		numField("smoothnessYaw", "gyro.smoothnessYaw", "yaw", 0.001, 1.0);
		numField("smoothnessRoll", "gyro.smoothnessRoll", "roll", 0.001, 1.0);
		numField("horizonLock", modeKeys.horizonLock, "horizonLock", 0, 100, "%");
		numField(
			"horizonRoll",
			modeKeys.horizonRoll,
			"horizonRoll",
			-180,
			180,
			"掳",
		);
		numField("fixedRoll", "gyro.fixedRoll", "fixedRoll", -180, 180, "掳");
		numField("fixedPitch", "gyro.fixedPitch", "fixedPitch", -90, 90, "掳");
		numField("fixedYaw", "gyro.fixedYaw", "fixedYaw", -180, 180, "掳");
		numField("fov", "gyro.fov", "FOV", 0.1, 1.0);
		numField(
			"lensCorrectionAmount",
			"gyro.lensCorrectionAmount",
			"lensCorr",
			0,
			1.0,
		);
		numField(
			"frameReadoutTime",
			"gyro.frameReadoutTime",
			"frameReadoutTime",
			0,
			100,
			"ms",
		);
		numField(
			"syncOffset",
			modeKeys.syncOffset,
			"syncOffset",
			-5000,
			5000,
			"ms",
		);

		if (changes.length === 0) {
			return { success: false, message: "No parameters provided to update." };
		}

		await host.updateElements({
			updates: [
				{
					trackId: resolved.track.id,
					elementId: resolved.element.id,
					patch: {
						params: { ...resolved.element.params, ...paramUpdates },
					},
				},
			],
		});

		return {
			success: true,
			message: `Stabilization updated: ${changes.join(", ")}.`,
			undoable: true,
		};
	},
};

const getStabilizationStatus: PluginToolFactory = {
	name: "get_stabilization_status",
	annotations: {
		readOnly: true,
		destructive: false,
		idempotent: true,
		requiresApproval: false,
		executionMode: "parallel",
	},
	description:
		"Get the current gyro stabilization settings for a video element. " +
		"Returns enabled state, smoothing method, all smoothing params, lens, and advanced settings.",
	parameters: {
		type: "object",
		properties: {
			elementId: { type: "string", description: "Target element ID" },
		},
		required: ["elementId"],
	},
	async execute(args, host): Promise<PluginToolResult> {
		const resolved = host.resolveElement(args.elementId as string);
		if (!resolved) {
			return {
				success: false,
				message: `Element not found: ${args.elementId}`,
			};
		}

		const asset = host.getMediaAsset(resolved.element.id);
		if (!asset?.gyro) {
			return {
				success: true,
				message: "This element has no gyro data.",
				data: { hasGyro: false },
			};
		}
		const detectedReadoutTime =
			typeof asset.gyro === "object" &&
			asset.gyro !== null &&
			"frameReadoutTime" in asset.gyro &&
			typeof asset.gyro.frameReadoutTime === "number"
				? asset.gyro.frameReadoutTime
				: 0;

		const p = resolved.element.params;
		const enabled = p["gyro.enabled"] === true;
		const catalog = getActiveGyroMethodCatalog(asset);
		const mode = p["gyro.mode"] ?? catalog.defaults.mode;
		const modeKeys = gyroModeParamKeys(mode);
		const selection = resolveAvailableGyroSelection(
			{
				mode,
				fusion: p[modeKeys.fusion],
				smoothing: p[modeKeys.smoothing],
				panoramic: !!asset.panoramic,
			},
			asset,
		);
		const fusionMethod = selection.fusion;
		const method = selection.smoothing;

		const data: Record<string, unknown> = {
			hasGyro: true,
			mode,
			enabled,
			fusionMethod,
			gravityAssist: (p[modeKeys.gravity] as boolean) ?? true,
			smoothingMethod: method,
			smoothness: (p[modeKeys.smoothness] as number) ?? 1.0,
			perAxis: p["gyro.perAxis"] === true,
			smoothnessPitch: (p["gyro.smoothnessPitch"] as number) ?? 0.5,
			smoothnessYaw: (p["gyro.smoothnessYaw"] as number) ?? 0.5,
			smoothnessRoll: (p["gyro.smoothnessRoll"] as number) ?? 0.5,
			horizonLock: (p[modeKeys.horizonLock] as number) ?? 100,
			horizonRoll: (p[modeKeys.horizonRoll] as number) ?? 0,
			fixedRoll: (p["gyro.fixedRoll"] as number) ?? 0,
			fixedPitch: (p["gyro.fixedPitch"] as number) ?? 0,
			fixedYaw: (p["gyro.fixedYaw"] as number) ?? 0,
			fov: (p["gyro.fov"] as number) ?? 1.0,
			lensCorrectionAmount: (p["gyro.lensCorrectionAmount"] as number) ?? 1.0,
			rollingShutterEnabled:
				(p["gyro.rollingShutterEnabled"] as boolean) ?? detectedReadoutTime > 0,
			frameReadoutTime: (p["gyro.frameReadoutTime"] as number) ?? 0,
			frameReadoutDirection:
				(p["gyro.frameReadoutDirection"] as string) ?? "auto",
			syncOffset: (p[modeKeys.syncOffset] as number) ?? 0,
			dumpDebug: p["gyro.dumpDebug"] === true,
		};

		const status = enabled
			? `enabled, fusion=${fusionMethod}, method=${method}`
			: "disabled";
		return {
			success: true,
			message: `Stabilization: ${status}.`,
			data,
		};
	},
};

// 鈹€鈹€ Skill Definition 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

const gyroStabilizerSkillBase: PluginAgentSkill = {
	id: "gyro-stabilizer",
	name: "Gyro Stabilizer",
	description:
		"Gyro-based video stabilization 鈥?smoothing, lens correction, and rolling shutter",
	toolRefs: ["set_stabilization", "get_stabilization_status"],
	toolFactories: [setStabilization, getStabilizationStatus],
	promptLayers: [
		{
			id: "skill-gyro-stabilizer",
			priority: 35,
			content: `## Gyro Stabilizer Skill
- Use get_stabilization_status to check current settings and whether gyro data exists.
- Use set_stabilization to enable/configure gyro stabilization.
- Only use fusion and smoothing methods exposed by the active provider.
- If stabilization + panorama coexist, lens correction is handled by panorama.
- Rolling shutter settings compensate for CMOS scan-line delay.
- Sync offset aligns gyro data timing with video frames.`,
		},
	],
};

type ToolProperties = Record<string, Record<string, unknown>>;
const properties = setStabilization.parameters.properties as ToolProperties;
export function createGyroStabilizerSkill(): PluginAgentSkill {
	const catalog = getActiveGyroMethodCatalog();
	const dynamicSetStabilization: PluginToolFactory = {
		...setStabilization,
		parameters: {
			...setStabilization.parameters,
			properties: {
				...properties,
				fusionMethod: {
					...properties.fusionMethod,
					enum: catalog.fusion.map(({ id }) => id),
				},
				smoothingMethod: {
					...properties.smoothingMethod,
					enum: catalog.smoothing.map(({ id }) => id),
				},
			},
		},
	};
	return {
		...gyroStabilizerSkillBase,
		toolFactories: [dynamicSetStabilization, getStabilizationStatus],
	};
}
