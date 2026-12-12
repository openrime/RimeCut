import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import { buildEffectElement } from "@/lib/timeline/element-utils";
import { mediaTime } from "@/lib/wasm";
import type { ToolContext } from "../tool-context";

export function createAddEffectTool(ctx: ToolContext): AgentTool {
	return {
		name: "add_effect",
		annotations: EDIT_ANNOTATIONS,
		description:
			"Add a standalone effect element to the timeline. Use list_effects first to discover valid effect types. Time in seconds.",
		parameters: {
			type: "object",
			properties: {
				effectType: { type: "string", description: "Effect type identifier" },
				startTime: {
					type: "number",
					description: "Start time in seconds (default: playhead position)",
				},
				duration: {
					type: "number",
					description: "Duration in seconds (default: 5)",
				},
			},
			required: ["effectType"],
		},
		async execute(args) {
			const editor = ctx.editor();
			const startTimeTicks = ctx.convert.toTicks(
				(args.startTime as number) ??
					ctx.convert.toSeconds(editor.playback.getCurrentTime()),
			);
			const durationTicks = args.duration
				? ctx.convert.toTicks(args.duration as number)
				: ctx.convert.toTicks(5);
			const element = buildEffectElement({
				effectType: args.effectType as string,
				startTime: mediaTime({ ticks: startTimeTicks }),
				duration: mediaTime({ ticks: durationTicks }),
			});
			await editor.timeline.insertElement({
				element,
				placement: { mode: "auto", trackType: "effect" },
			});
			return {
				success: true,
				message: `Added effect "${args.effectType}" at ${ctx.convert.toSeconds(startTimeTicks)}s (${ctx.convert.toSeconds(durationTicks)}s)`,
				undoable: true,
			};
		},
	};
}
