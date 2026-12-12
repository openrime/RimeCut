import { sphereCameraMetrics } from "rimecut-wasm";
import type {
	PluginAgentSkill,
	PluginToolFactory,
	PluginToolResult,
} from "@rimecut/api";
import {
	PANORAMA_MODE_DEFAULTS,
	PANORAMA_PRESETS,
	type PanoramaPreset,
	PANORAMA_MODE_OPTIONS,
	type PanoramaMode,
} from "./constants";
import {
	canSelectStitchMode,
	getAvailableStitchModes,
} from "./stitch-mode-availability";

// ── Tool Factories ──────────────────────────────────────────────────────

const setPanoramaMode: PluginToolFactory = {
	name: "set_panorama_mode",
	hostUndoable: true,
	annotations: {
		readOnly: false,
		destructive: false,
		idempotent: false,
		requiresApproval: false,
		executionMode: "serial",
	},
	description:
		"Set the panorama projection mode for a 360° video element. " +
		"Rewrites base FOV/AVM distance/distortion/pan/tilt/roll to mode defaults (existing keyframes on those paths are preserved). " +
		"Auto-pauses playback if running. " +
		"Lens presets wide, ultra-wide, dewarp and little-planet use the shared unified-sphere camera; avm is a rider-behind bowl reprojection; erp is full-sphere output.",
	parameters: {
		type: "object",
		properties: {
			elementId: { type: "string", description: "Target element ID" },
			mode: {
				type: "string",
				enum: PANORAMA_MODE_OPTIONS.map((o) => o.value),
				description: "Projection mode",
			},
		},
		required: ["elementId", "mode"],
	},
	async execute(args, host): Promise<PluginToolResult> {
		const mode = args.mode as PanoramaPreset;
		const defaults = PANORAMA_PRESETS[mode];
		if (!defaults) {
			return {
				success: false,
				message: `Unknown panorama mode: ${mode}. Valid: ${PANORAMA_MODE_OPTIONS.map((o) => o.value).join(", ")}`,
			};
		}

		const resolved = host.resolveElement(args.elementId as string);
		if (!resolved) {
			return {
				success: false,
				message: `Element not found: ${args.elementId}`,
			};
		}

		// Panorama view params drive a live shader — mid-play mutation is jittery
		// and the tab UI locks itself during playback for the same reason. Pause
		// first so the change lands on a stable frame; caller sees this in the
		// returned message.
		const wasPaused = host.pausePlayback();

		await host.updateElements({
			updates: [
				{
					trackId: resolved.track.id,
					elementId: resolved.element.id,
					patch: {
						params: {
							...resolved.element.params,
							"panorama.mode": defaults.mode,
							"panorama.preset": mode,
							"panorama.fov": defaults.fov,
							"panorama.avmDistance": defaults.avmDistance,
							"panorama.distortion": defaults.distortion,
							"panorama.pan": defaults.pan,
							"panorama.tilt": defaults.tilt,
							"panorama.roll": defaults.roll,
						},
					},
				},
			],
		});

		const label =
			PANORAMA_MODE_OPTIONS.find((o) => o.value === mode)?.label ?? mode;
		const prefix = wasPaused ? "Paused playback and " : "";
		return {
			success: true,
			message: `${prefix}set panorama mode to ${label} (view angle ${defaults.fov}°, tilt ${defaults.tilt}°${defaults.mode === "avm" ? `, distance ${defaults.avmDistance}m` : ""}). Note: this rewrote base pan/tilt/roll/fov/distortion/avmDistance to mode defaults — any existing keyframes on those paths are preserved and will resume driving the value once the playhead enters their range.`,
			undoable: true,
		};
	},
};

const setPanoramaParams: PluginToolFactory = {
	name: "set_panorama_params",
	hostUndoable: true,
	annotations: {
		readOnly: false,
		destructive: false,
		idempotent: false,
		requiresApproval: false,
		executionMode: "serial",
	},
	description:
		"Adjust base panorama parameters for a 360° video element (writes to element.params, not keyframes — use batch_keyframes for camera-move keyframes). " +
		"All fields optional — only provided fields are updated. " +
		"Auto-pauses playback if running. " +
		"Sphere fov is horizontal coverage H, within 1–359° and the distortion domain; AVM fov: 1–180°. AVM follow distance: 1–8 metres. Distortion: 0 to 1. Pan/Tilt/Roll: unbounded (multi-turn allowed for keyframed camera moves). " +
		"Stitch modes: direct, adaptive, intelligent (AI stitching with static-scene enhancement), and disflow (optical flow stitching), subject to runtime availability.",
	parameters: {
		type: "object",
		properties: {
			elementId: { type: "string", description: "Target element ID" },

			fov: {
				type: "number",
				minimum: 1,
				maximum: 359,
				description:
					"Horizontal field of view H in degrees; sphere 1..359 within the current distortion domain, AVM 1..180",
			},
			avmDistance: {
				type: "number",
				minimum: 1,
				maximum: 8,
				description:
					"AVM virtual eye distance behind the source camera in metres (default 4; UI step 0.1). Only affects AVM; keyframe panorama.avmDistance for animated distance.",
			},
			distortion: {
				type: "number",
				minimum: 0,
				maximum: 1,
				description: "Sphere distortion: 0 pinhole, 1 stereographic",
			},
			pan: {
				type: "number",
				description:
					"Horizontal rotation, degrees (unbounded — 720° means two full turns for keyframe interpolation)",
			},
			tilt: {
				type: "number",
				description: "Vertical rotation, degrees (unbounded)",
			},
			roll: {
				type: "number",
				description: "Roll rotation, degrees (unbounded)",
			},
			stitchMode: {
				type: "string",
				enum: ["direct", "adaptive", "intelligent", "disflow"],
				description: "Stitch algorithm",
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

		for (const key of [
			"fov",
			"avmDistance",
			"distortion",
			"pan",
			"tilt",
			"roll",
		] as const) {
			const value = args[key];
			if (
				value !== undefined &&
				(typeof value !== "number" || !Number.isFinite(value))
			) {
				return { success: false, message: `${key} must be a finite number.` };
			}
		}
		const paramUpdates: Record<string, unknown> = {};
		const changes: string[] = [];

		const mode = resolved.element.params["panorama.mode"] ?? "little-planet";
		if (args.correction !== undefined)
			return {
				success: false,
				message:
					"Legacy correction is unsupported; use distortion (0 pinhole, 1 stereographic).",
			};
		if (args.fov !== undefined) {
			const v = args.fov as number;
			if (mode === "erp" || v < 1 || v > (mode === "avm" ? 180 : 359))
				return {
					success: false,
					message: "fov requires sphere HFOV 1..359 or AVM framing FOV 1..180.",
				};
			paramUpdates["panorama.fov"] = v;
			changes.push(`FOV=${v}°`);
		}
		if (args.avmDistance !== undefined) {
			const v = Math.max(1, Math.min(8, args.avmDistance as number));
			paramUpdates["panorama.avmDistance"] = v;
			changes.push(`avmDistance=${v}m`);
		}
		if (args.distortion !== undefined) {
			const v = args.distortion as number;
			if (mode !== "little-planet" || v < 0 || v > 1)
				return {
					success: false,
					message: "distortion requires a sphere lens and a value within 0..1.",
				};
			paramUpdates["panorama.distortion"] = v;
			changes.push(`distortion=${v}`);
		}
		if (args.pan !== undefined) {
			const v = args.pan as number;
			paramUpdates["panorama.pan"] = v;
			changes.push(`pan=${v}°`);
		}
		if (args.tilt !== undefined) {
			const v = args.tilt as number;
			paramUpdates["panorama.tilt"] = v;
			changes.push(`tilt=${v}°`);
		}
		if (args.roll !== undefined) {
			const v = args.roll as number;
			paramUpdates["panorama.roll"] = v;
			changes.push(`roll=${v}°`);
		}
		if (args.stitchMode !== undefined) {
			if (
				typeof args.stitchMode !== "string" ||
				!canSelectStitchMode(args.stitchMode)
			) {
				return {
					success: false,
					message: `Unavailable panorama stitch mode. Available: ${getAvailableStitchModes()
						.map((mode) => (mode === "intelligent" ? "AI拼接" : mode))
						.join(", ")}.`,
				};
			}
			paramUpdates["panorama.stitchMode"] = args.stitchMode;
			changes.push(
				`stitch=${args.stitchMode === "intelligent" ? "AI拼接" : args.stitchMode}`,
			);
		}

		if (
			mode === "little-planet" &&
			(args.fov !== undefined || args.distortion !== undefined)
		) {
			const merged = { ...resolved.element.params, ...paramUpdates };
			try {
				const h = Number(
					merged["panorama.fov"] ?? PANORAMA_MODE_DEFAULTS[mode].fov,
				);
				const e = Number(
					merged["panorama.distortion"] ??
						PANORAMA_MODE_DEFAULTS[mode].distortion,
				);
				const metrics = sphereCameraMetrics(h, e, host.getOutputAspect());
				if (h < metrics[1] - 1e-9 || h > metrics[2] + 1e-9)
					return {
						success: false,
						message: `This H/e pair is outside the zoom range for the current aspect; H must be ${metrics[1]}–${metrics[2]} degrees at e=${e}.`,
					};
			} catch (error) {
				return { success: false, message: String(error) };
			}
		}
		if (changes.length === 0) {
			return { success: false, message: "No parameters provided to update." };
		}

		// Same rationale as set_panorama_mode: base-param writes during playback
		// jitter the running shader and the tab UI locks itself. Pause first so
		// the write lands on a stable frame.
		const wasPaused = host.pausePlayback();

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

		const prefix = wasPaused ? "Paused playback and " : "";
		return {
			success: true,
			message: `${prefix}updated panorama: ${changes.join(", ")}.`,
			undoable: true,
		};
	},
};

const getPanoramaStatus: PluginToolFactory = {
	name: "get_panorama_status",
	annotations: {
		readOnly: true,
		destructive: false,
		idempotent: true,
		requiresApproval: false,
		executionMode: "parallel",
	},
	description:
		"Get the current panorama projection settings for a video element. " +
		"Returns mode, FOV, AVM distance, distortion, pan/tilt/roll, and stitch mode.",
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

		const p = resolved.element.params;
		const mode = (p["panorama.mode"] as string) ?? "none";

		if (mode === "none" || !PANORAMA_MODE_DEFAULTS[mode as PanoramaMode]) {
			return {
				success: true,
				message: "This element has no panorama settings.",
				data: { isPanoramic: false },
			};
		}

		const defaults = PANORAMA_MODE_DEFAULTS[mode as PanoramaMode];
		const data = {
			isPanoramic: true,
			mode,
			fov: (p["panorama.fov"] as number) ?? defaults.fov,
			avmDistance:
				(p["panorama.avmDistance"] as number) ?? defaults.avmDistance,
			distortion: (p["panorama.distortion"] as number) ?? defaults.distortion,
			pan: (p["panorama.pan"] as number) ?? defaults.pan,
			tilt: (p["panorama.tilt"] as number) ?? defaults.tilt,
			roll: (p["panorama.roll"] as number) ?? defaults.roll,
			stitchMode: (p["panorama.stitchMode"] as string) ?? "direct",
		};

		const label =
			PANORAMA_MODE_OPTIONS.find((o) => o.value === mode)?.label ?? mode;
		return {
			success: true,
			message: `Panorama: ${label}, view angle ${data.fov}°${mode === "avm" ? `, distance ${data.avmDistance}m` : ""}, stitch=${data.stitchMode === "intelligent" ? "AI拼接" : data.stitchMode}, pan=${data.pan}° tilt=${data.tilt}° roll=${data.roll}°.`,
			data,
		};
	},
};

// ── Skill Definition ────────────────────────────────────────────────────

export const panoramaSkill: PluginAgentSkill = {
	id: "panorama",
	name: "Panorama / 360°",
	description:
		"360° panorama projection control — mode, FOV, AVM distance, distortion, pan/tilt/roll, stitch",
	toolRefs: ["set_panorama_mode", "set_panorama_params", "get_panorama_status"],
	toolFactories: [setPanoramaMode, setPanoramaParams, getPanoramaStatus],
	promptLayers: [
		{
			id: "skill-panorama",
			priority: 35,
			content: `## Panorama / 360° Skill
- Use get_panorama_status to check current settings before making changes.
- Use set_panorama_mode to switch projection (wide/ultra-wide/little-planet/dewarp/avm/erp). This rewrites base pan/tilt/roll/fov/distortion/avmDistance to mode defaults; any existing keyframes on those paths are preserved and continue to drive the value once the playhead enters their range.
- "ERP" outputs a 2:1 equirectangular (lat/long) image — screen UV maps directly to lon/lat. FOV/Distortion are inert; only Pan/Tilt/Roll apply. Set the sequence to 2:1 for an undistorted result.
- "AVM" is a rider-behind bowl reprojection, with default tilt=+30°, horizontal FOV=100° and avmDistance=4 metres. The source camera is assumed 1.5m above ground, and the virtual eye 2.5m high and 1–8m behind the source (panorama.avmDistance). The approximate bowl has a 4m flat radius and bend 0.08 beyond it. All source lenses share one optical center, with no lens translations. This is not measured depth: objects above the bowl and uneven terrain can distort. Distortion is inert; existing pan/tilt/roll and stabilization still apply.
- Use set_panorama_params to fine-tune FOV, avmDistance, distortion, pan/tilt/roll, stitch mode; use batch_keyframes on panorama.avmDistance for an independent animated follow distance.
- For clip-bound camera movements use the panorama-movement-design skill and its canonical templates; calibrated tiny-planet presets use tilt=+90° for the verified ground-centered start. Do not infer orientation from the legacy static mode default.
- Stitch mode "adaptive" blends dual-lens seams more smoothly than "direct".
- AI拼接 uses the stitch mode ID "intelligent" and shares the seam brightness and color correction setting with Adaptive.
- AI stitching uses "intelligent" and applies the static-scene EMA enhancement in its temporal filter.
- Sphere fov is actual HFOV H (1–359° within its reachable distortion domain). Distortion e: 0 pinhole, 1 stereographic. H/e are the only authored lens channels; V is derived internally. Automatic zoom follows an anchored reversible path; playback evaluates stored H/e directly.
- Clip-bound movements are edited in the movement lane (duration, FOV retuning and Bézier easing). Do not write batch_keyframes onto channels already owned by a movement range. Use batch_keyframes only for independent manual animation; set_panorama_params edits base params, not movement curves.
- If the transport is playing when set_panorama_mode or set_panorama_params runs, playback is paused automatically before the write; the returned message spells this out so the user is not surprised.`,
		},
	],
};
