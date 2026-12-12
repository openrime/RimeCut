import type { AgentTool } from "rimeagent";
import { READ_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";

export function createGetTimelineTool(ctx: ToolContext): AgentTool {
	return {
		name: "get_timeline",
		annotations: READ_ANNOTATIONS,
		description:
			"Get the current timeline state including all tracks, elements, and playhead position. Does NOT include media library — use list_media for available assets.",
		parameters: { type: "object", properties: {}, required: [] },
		async execute() {
			const text = ctx.buildTimelineContext();
			return text
				? { success: true, message: text }
				: { success: false, message: "No active timeline" };
		},
	};
}
