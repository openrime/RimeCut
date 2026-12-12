import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";

export function createSetTransitionDurationTool(ctx: ToolContext): AgentTool {
	return {
		name: "set_transition_duration",
		annotations: EDIT_ANNOTATIONS,
		description:
			"Set the duration of an existing transition on the timeline. Time in seconds.",
		parameters: {
			type: "object",
			properties: {
				transitionId: {
					type: "string",
					description: "Transition ID (full, 8-char prefix, or type name)",
				},
				duration: { type: "number", description: "New duration in seconds" },
			},
			required: ["transitionId", "duration"],
		},
		async execute(args) {
			const durationTicks = ctx.convert.toTicks(args.duration as number);
			if (durationTicks <= 0)
				return { success: false, message: "duration must be positive" };
			const result = await ctx.editor().timeline.setTransitionDuration({
				target: { mode: "first-match", query: args.transitionId as string },
				duration: durationTicks,
				policy: "direct",
			});
			if (result.status === "failed")
				return {
					success: false,
					message:
						result.error.message === "transition not found"
							? `Transition "${args.transitionId}" not found. Use get_timeline to see current transitions.`
							: result.error.message,
				};
			if (result.status !== "applied")
				return { success: true, message: "Transition unchanged." };
			return {
				success: true,
				message: `Set duration of "${args.transitionId}" to ${args.duration}s`,
				undoable: true,
			};
		},
	};
}
