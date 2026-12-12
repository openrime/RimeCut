import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";

export function createSetSpeedTool(ctx: ToolContext): AgentTool {
	return {
		name: "set_speed",
		annotations: EDIT_ANNOTATIONS,
		description:
			"Set a constant playback speed for a video or audio element, replacing any speed-keyframe curve (0.5 = half speed, 2.0 = double speed). Preserves source in/out and derives clip duration. Supports fuzzy ID.",
		parameters: {
			type: "object",
			properties: {
				elementId: {
					type: "string",
					description: "Element ID (full, 8-char prefix, or name)",
				},
				rate: {
					type: "number",
					description: "Constant playback rate (0.01 to 5.0)",
				},
				maintainPitch: {
					type: "boolean",
					description:
						"Maintain audio pitch when changing speed (default: true)",
				},
			},
			required: ["elementId", "rate"],
		},
		async execute(args) {
			const resolved = ctx.resolve.element(args.elementId as string);
			if (!resolved)
				return {
					success: false,
					message: `Element "${args.elementId}" not found.`,
				};

			const rate = args.rate as number;
			if (!Number.isFinite(rate) || rate < 0.01 || rate > 5)
				return { success: false, message: "Rate must be between 0.01 and 5.0" };

			await ctx.editor().timeline.editAnimationIntents({
				edits: [
					{
						kind: "retime",
						action: "set-constant",
						trackId: resolved.track.id,
						elementId: resolved.element.id,
						rate,
						maintainPitch: (args.maintainPitch as boolean) ?? true,
					},
				],
			});
			return {
				success: true,
				message: `Set speed of "${resolved.element.name}" to ${rate}x`,
				undoable: true,
			};
		},
	};
}
