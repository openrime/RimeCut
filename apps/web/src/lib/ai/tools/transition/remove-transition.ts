import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";

export function createRemoveTransitionTool(ctx: ToolContext): AgentTool {
	return {
		name: "remove_transition",
		annotations: EDIT_ANNOTATIONS,
		description:
			"Remove a transition from the timeline. Use the transition ID (from get_timeline output), 8-char prefix, or transition type name to identify it.",
		parameters: {
			type: "object",
			properties: {
				transitionId: {
					type: "string",
					description: "Transition ID (full, 8-char prefix, or type name)",
				},
			},
			required: ["transitionId"],
		},
		async execute(args) {
			const result = await ctx.editor().timeline.removeTransition({
				target: { mode: "first-match", query: args.transitionId as string },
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
				message: `Removed transition "${args.transitionId}"`,
				undoable: true,
			};
		},
	};
}
