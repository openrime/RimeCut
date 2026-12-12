import type {
	PluginAgentSkill,
	PluginToolFactory,
	PluginToolResult,
} from "@rimecut/api";
import { panoramaMovementPresets } from "./movement-presets";

const HOST_TICKS_PER_SECOND = 120_000;

const applyPanoramaMovement: PluginToolFactory = {
	name: "apply_panorama_movement",
	hostUndoable: true,
	annotations: {
		readOnly: false,
		destructive: false,
		idempotent: false,
		requiresApproval: false,
		executionMode: "serial",
	},
	description:
		"Apply one canonical clip-bound panorama movement preset through the same undoable timeline action used by the Movement tab. Auto-pauses playback if running. Start time is local to the target clip.",
	parameters: {
		type: "object",
		properties: {
			elementId: {
				type: "string",
				description: "Target panorama video element ID",
			},
			presetId: {
				type: "string",
				enum: panoramaMovementPresets.map(({ id }) => id),
				description: "Canonical panorama movement preset ID",
			},
			startTimeSeconds: {
				type: "number",
				minimum: 0,
				description:
					"Movement start time in seconds, local to the clip (default 0)",
			},
		},
		required: ["elementId", "presetId"],
	},
	async execute(args, host): Promise<PluginToolResult> {
		const preset = panoramaMovementPresets.find(
			({ id }) => id === args.presetId,
		);
		if (!preset) {
			return {
				success: false,
				message: `Unknown panorama movement preset: ${String(args.presetId)}.`,
			};
		}

		const resolved = host.resolveElement(String(args.elementId));
		if (!resolved) {
			return {
				success: false,
				message: `Element not found: ${String(args.elementId)}.`,
			};
		}

		const startTimeSeconds = args.startTimeSeconds ?? 0;
		if (
			typeof startTimeSeconds !== "number" ||
			!Number.isFinite(startTimeSeconds) ||
			startTimeSeconds < 0
		) {
			return {
				success: false,
				message: "startTimeSeconds must be a non-negative finite number.",
			};
		}

		const wasPaused = host.pausePlayback();
		try {
			const movement = await host.applyMovementPreset({
				trackId: resolved.track.id,
				elementId: resolved.element.id,
				preset,
				startTime: Math.round(startTimeSeconds * HOST_TICKS_PER_SECOND),
			});
			const prefix = wasPaused ? "Paused playback and " : "";
			return {
				success: true,
				message: `${prefix}applied panorama movement ${preset.id} at ${startTimeSeconds}s.`,
				data: {
					elementId: resolved.element.id,
					trackId: resolved.track.id,
					movementId: movement.id,
					presetId: preset.id,
					startTime: movement.startTime,
					duration: movement.duration,
				},
				undoable: true,
			};
		} catch (cause) {
			return {
				success: false,
				message: cause instanceof Error ? cause.message : String(cause),
			};
		}
	},
};

export const panoramaMovementSkill: PluginAgentSkill = {
	id: "panorama-movement-design",
	name: "Panorama movement design",
	description:
		"Design and apply clip-bound tiny-planet reveals, retreats, one/two-turn orbits and sky flips, with horizontal FOV endpoints and Bezier transitions.",
	toolRefs: [applyPanoramaMovement.name],
	toolFactories: [applyPanoramaMovement],
	promptLayers: [
		{
			id: "skill-panorama-movement-design",
			priority: 46,
			content: `# Panorama movement design
1. Confirm the target is panorama media, then choose one canonical preset from the list below.
2. Use apply_panorama_movement for a real timeline edit. startTimeSeconds is local to the clip. Never claim an edit was applied without a successful tool result.
3. Planet-reveal animates from the calibrated little-planet preset to the wide preset (H≈311.2622→142.3969 degrees, e=1→0.6) with the same easing; planet-retreat reverses the complete H/e pair. Orbit and sky-flip inherit both lens channels. Store panorama.fov (H) and panorama.distortion (e); V is internal and has no authored channel. Playback and export evaluate authored H/e directly, independently of mouse zoom history. AVM retains its 1–180 degree bowl FOV and 1–8m distance.
4. Preserve unbounded pan values. 720° means two complete turns; do not normalize it to 0°.
5. Movement ranges own their channels. Do not also write batch_keyframes on channels covered by the range.
6. After application, check start/middle/end framing, seams, poles, ground orientation, continuity after completion, undo, save/reopen and preview/export parity.
7. Before the first movement hold its start pose; after the last hold its end pose. Gaps interpolate between visible endpoints with outgoing Bezier easing. Edit start/end HFOV independently in movement settings. Never alter stabilization to repair a camera move.

Canonical presets:
${panoramaMovementPresets
	.map(
		({ id, duration }) =>
			`- ${id}: default duration ${duration / HOST_TICKS_PER_SECOND}s`,
	)
	.join("\n")}`,
		},
	],
};
