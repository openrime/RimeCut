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
	hostUndoable: true,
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

const manageTrackingTarget: PluginToolFactory = {
	name: "manage_tracking_target",
	description: "Create, edit, lock or remove a tracking marker or region.",
	hostUndoable: true,
	annotations: {
		readOnly: false,
		destructive: false,
		idempotent: false,
		requiresApproval: false,
		executionMode: "serial",
	},
	parameters: {
		type: "object",
		properties: {
			elementId: { type: "string" },
			action: { type: "string", enum: ["add", "update", "lock", "remove"] },
			kind: { type: "string", enum: ["marker", "region"] },
			id: { type: "string" },
			position: {
				type: "object",
				properties: { x: { type: "number" }, y: { type: "number" } },
				required: ["x", "y"],
			},
			bbox: {
				type: "object",
				properties: {
					x: { type: "number" },
					y: { type: "number" },
					width: { type: "number", minimum: 0 },
					height: { type: "number", minimum: 0 },
				},
				required: ["x", "y", "width", "height"],
			},
			referenceFrame: { type: "number", minimum: 0 },
			locked: { type: "boolean" },
			searchRadius: { type: "number", minimum: 1 },
			patternRadius: { type: "number", minimum: 1 },
			motionModel: {
				type: "string",
				enum: ["translation", "affine", "homography"],
			},
		},
		required: ["elementId", "action", "kind"],
	},
	async execute(args, host) {
		const resolved = host.resolveElement(args.elementId as string);
		if (!resolved) return { success: false, message: "Element not found." };
		const kind = args.kind as "marker" | "region";
		if (args.action !== "add" && typeof args.id !== "string")
			return { success: false, message: "Existing target id is required." };
		const key =
			kind === "marker" ? "tracking.markersList" : "tracking.regionsList";
		const countKey =
			kind === "marker" ? "tracking.markers" : "tracking.regions";
		const raw = resolved.element.params[key];
		let entries: Array<Record<string, unknown>>;
		try {
			entries =
				raw === undefined || raw === ""
					? []
					: (JSON.parse(raw as string) as Array<Record<string, unknown>>);
		} catch {
			return {
				success: false,
				message: "Tracking target list is malformed; repair it before editing.",
			};
		}
		if (
			!Array.isArray(entries) ||
			entries.some((entry) => !entry || typeof entry.id !== "string")
		)
			return {
				success: false,
				message: "Tracking target list is malformed; repair it before editing.",
			};
		let next: Array<Record<string, unknown>>;
		let id = args.id as string | undefined;
		if (args.action === "add") {
			if (
				typeof args.referenceFrame !== "number" ||
				!Number.isFinite(args.referenceFrame) ||
				args.referenceFrame < 0
			)
				return {
					success: false,
					message: "A non-negative referenceFrame is required.",
				};
			id =
				kind +
				"-" +
				(typeof crypto !== "undefined" && "randomUUID" in crypto
					? crypto.randomUUID()
					: Date.now().toString(36));
			if (kind === "marker") {
				const p = args.position as { x: number; y: number } | undefined;
				if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y))
					return {
						success: false,
						message: "Finite marker coordinates are required.",
					};
				next = [
					...entries,
					{
						id,
						position: p,
						searchRadius: args.searchRadius ?? 10,
						patternRadius: args.patternRadius ?? 11,
						referenceFrame: args.referenceFrame,
						color: "#ef4444",
						locked: false,
					},
				];
			} else {
				const b = args.bbox as
					| { x: number; y: number; width: number; height: number }
					| undefined;
				if (
					!b ||
					![b.x, b.y, b.width, b.height].every(Number.isFinite) ||
					b.width <= 0 ||
					b.height <= 0
				)
					return {
						success: false,
						message: "A finite region bbox with positive size is required.",
					};
				next = [
					...entries,
					{
						id,
						bbox: b,
						referenceFrame: args.referenceFrame,
						motionModel: args.motionModel ?? "translation",
						color: "#ef4444",
						locked: false,
					},
				];
			}
		} else {
			const index = entries.findIndex((entry) => entry.id === id);
			if (index < 0)
				return { success: false, message: "Tracking target not found." };
			if (args.action === "remove")
				next = entries.filter((entry) => entry.id !== id);
			else {
				if (
					args.action === "update" &&
					args.referenceFrame !== undefined &&
					(typeof args.referenceFrame !== "number" ||
						!Number.isFinite(args.referenceFrame) ||
						args.referenceFrame < 0)
				)
					return {
						success: false,
						message: "referenceFrame must be non-negative.",
					};
				if (args.action === "update" && kind === "marker" && args.position) {
					const p = args.position as { x: number; y: number };
					if (!Number.isFinite(p.x) || !Number.isFinite(p.y))
						return {
							success: false,
							message: "Marker coordinates must be finite.",
						};
				}
				if (args.action === "update" && kind === "region" && args.bbox) {
					const b = args.bbox as {
						x: number;
						y: number;
						width: number;
						height: number;
					};
					if (
						![b.x, b.y, b.width, b.height].every(Number.isFinite) ||
						b.width <= 0 ||
						b.height <= 0
					)
						return {
							success: false,
							message: "Region bbox must be finite with positive size.",
						};
				}
				if (
					args.action === "update" &&
					kind === "marker" &&
					args.searchRadius !== undefined &&
					(typeof args.searchRadius !== "number" ||
						!Number.isFinite(args.searchRadius) ||
						args.searchRadius < 1)
				)
					return {
						success: false,
						message: "searchRadius must be at least 1.",
					};
				if (
					args.action === "update" &&
					kind === "marker" &&
					args.patternRadius !== undefined &&
					(typeof args.patternRadius !== "number" ||
						!Number.isFinite(args.patternRadius) ||
						args.patternRadius < 1)
				)
					return {
						success: false,
						message: "patternRadius must be at least 1.",
					};
				next = entries.map((entry, i) =>
					i !== index
						? entry
						: args.action === "lock"
							? {
									...entry,
									locked:
										typeof args.locked === "boolean"
											? args.locked
											: !entry.locked,
								}
							: {
									...entry,
									...(kind === "marker" && args.position
										? { position: args.position }
										: {}),
									...(kind === "region" && args.bbox
										? { bbox: args.bbox }
										: {}),
									...(args.referenceFrame !== undefined
										? { referenceFrame: args.referenceFrame }
										: {}),
									...(kind === "marker" && args.searchRadius !== undefined
										? { searchRadius: args.searchRadius }
										: {}),
									...(kind === "marker" && args.patternRadius !== undefined
										? { patternRadius: args.patternRadius }
										: {}),
								},
				);
			}
		}
		await host.updateElements({
			updates: [
				{
					trackId: resolved.track.id,
					elementId: resolved.element.id,
					patch: {
						params: {
							...resolved.element.params,
							[key]: JSON.stringify(next),
							[countKey]: next.length,
						},
					},
				},
			],
		});
		return {
			success: true,
			message: "Tracking target updated.",
			data: { id, count: next.length },
		};
	},
};

export const trackingSkill: PluginAgentSkill = {
	id: "tracking",
	name: "Motion Tracking",
	description:
		"Configure public tracking markers, regions, algorithms and bake lifecycle.",
	toolRefs: [
		getTrackingSettings.name,
		setTrackingSettings.name,
		manageTrackingTarget.name,
	],
	toolFactories: [
		getTrackingSettings,
		setTrackingSettings,
		manageTrackingTarget,
	],
	promptLayers: [
		{
			id: "skill-tracking",
			priority: 35,
			content:
				"Use get_tracking_settings before changing tracking. Provider algorithms are capability-owned; do not guess IDs.",
		},
	],
};
