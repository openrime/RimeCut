import type { AgentTool } from "rimeagent";
import { HISTORY_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";

export function createUndoTool(ctx: ToolContext): AgentTool {
	return {
		name: "undo",
		annotations: HISTORY_ANNOTATIONS,
		description: "Undo the last timeline operation",
		parameters: { type: "object", properties: {}, required: [] },
		async execute() {
			await ctx.editor().command.undo();
			return { success: true, message: "Undone last operation" };
		},
	};
}
