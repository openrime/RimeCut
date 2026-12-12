import type { AgentTool } from "rimeagent";
import { PLAYBACK_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";

export function createSeekTool(ctx: ToolContext): AgentTool {
	return {
		name: "seek",
		annotations: PLAYBACK_ANNOTATIONS,
		description: "Move the playhead to a specific time (seconds)",
		parameters: {
			type: "object",
			properties: { time: { type: "number", description: "Time in seconds" } },
			required: ["time"],
		},
		async execute(args) {
			const ticks = ctx.convert.toTicks(Math.max(0, args.time as number));
			ctx.editor().playback.seek({ time: ticks });
			return {
				success: true,
				message: `Playhead moved to ${ctx.convert.toSeconds(ticks)}s`,
			};
		},
	};
}
