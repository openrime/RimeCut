import type { AgentTool } from "rimeagent";
import { HISTORY_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";

export function createRedoTool(ctx: ToolContext): AgentTool {
	return {
		name: "redo",
		annotations: HISTORY_ANNOTATIONS,
		description: "Redo the last undone timeline operation",
		parameters: { type: "object", properties: {}, required: [] },
		async execute() {
			await ctx.editor().command.redo();
			return { success: true, message: "Redone last operation" };
		},
	};
}
