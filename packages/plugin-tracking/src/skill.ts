import type { PluginAgentSkill, PluginToolFactory } from "@rimecut/api";

const getTrackingSettings: PluginToolFactory = {
	name: "get_tracking_settings",
	annotations: {
		readOnly: true,
		destructive: false,
		idempotent: true,
		requiresApproval: false,
		executionMode: "parallel",
	},
	description:
		"Read tracking marker/region definitions and current tracking parameters for a video element.",
	parameters: {
		type: "object",
		properties: { elementId: { type: "string" } },
		required: ["elementId"],
	},
	async execute(args, host) {
		const resolved = host.resolveElement(args.elementId as string);
		if (!resolved) return { success: false, message: "Element not found." };
		return {
			success: true,
			message: "Tracking settings read.",
			data: {
				markerList: resolved.element.params["tracking.markersList"] ?? "[]",
				regionList: resolved.element.params["tracking.regionsList"] ?? "[]",
				params: resolved.element.params,
			},
		};
	},
};

const setTrackingSettings: PluginToolFactory = {
	name: "set_tracking_settings",
	annotations: {
		readOnly: false,
		destructive: false,
		idempotent: false,
		requiresApproval: false,
		executionMode: "serial",
	},
	description:
		"Set tracking model, direction, confidence and apply mode through the public plugin host.",
	parameters: {
		type: "object",
		properties: {
			elementId: { type: "string" },
			model: { type: "string" },
			direction: { type: "string", enum: ["forward", "backward", "both"] },
			confidenceThreshold: { type: "number", minimum: 0, maximum: 1 },
			applyMode: {
				type: "string",
				enum: ["position", "scale", "rotation", "all"],
			},
		},
		required: ["elementId"],
	},
	async execute(args, host) {
		const resolved = host.resolveElement(args.elementId as string);
		if (!resolved) return { success: false, message: "Element not found." };
		const patch: Record<string, unknown> = {};
		for (const [key, param] of [
			["model", "tracking.model"],
			["direction", "tracking.direction"],
			["confidenceThreshold", "tracking.confidenceThreshold"],
			["applyMode", "tracking.applyMode"],
		] as const)
			if (args[key] !== undefined) patch[param] = args[key];
		if (!Object.keys(patch).length)
			return { success: false, message: "No tracking settings supplied." };
		await host.updateElements({
			updates: [
				{
					trackId: resolved.track.id,
					elementId: resolved.element.id,
					patch: { params: { ...resolved.element.params, ...patch } },
				},
			],
		});
		return {
			success: true,
			message: "Tracking settings updated.",
			undoable: true,
			data: { params: patch },
		};
	},
};

export const trackingSkill: PluginAgentSkill = {
	id: "tracking",
	name: "Motion Tracking",
	description:
		"Configure public tracking markers, regions, algorithms and bake lifecycle.",
	toolRefs: [getTrackingSettings.name, setTrackingSettings.name],
	toolFactories: [getTrackingSettings, setTrackingSettings],
	promptLayers: [
		{
			id: "skill-tracking",
			priority: 35,
			content:
				"Use get_tracking_settings before changing tracking. Provider algorithms are capability-owned; do not guess IDs.",
		},
	],
};
