import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import type { TrackType } from "@/lib/timeline/types";
import type { ToolContext } from "../tool-context";

export function createAddTrackTool(ctx: ToolContext): AgentTool {
	return {
		name: "add_track",
		annotations: EDIT_ANNOTATIONS,
		description: "Add a new empty track to the timeline",
		parameters: {
			type: "object",
			properties: {
				type: {
					type: "string",
					enum: ["video", "audio", "text", "graphic", "effect"],
					description: "Track type",
				},
			},
			required: ["type"],
		},
		async execute(args) {
			const trackId = await ctx
				.editor()
				.timeline.addTrack({ type: args.type as TrackType });
			return {
				success: true,
				message: `Added ${args.type} track`,
				data: { trackId },
			};
		},
	};
}
