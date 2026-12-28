import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import { buildTextElement } from "@/lib/timeline/element-utils";
import { DEFAULTS } from "@/lib/timeline/defaults";
import type { ToolContext } from "../tool-context";

export function createAddTextTool(ctx: ToolContext): AgentTool {
	return {
		name: "add_text",
		annotations: EDIT_ANNOTATIONS,
		description: "Add a text overlay to the timeline. Time in seconds.",
		parameters: {
			type: "object",
			properties: {
				content: { type: "string", description: "Text content" },
				startTime: { type: "number", description: "Start time in seconds" },
				duration: { type: "number", description: "Duration in seconds" },
				fontSize: {
					type: "number",
					description: "Font size in pixels (default 15, typical range 8-30)",
				},
				color: {
					type: "string",
					description: "Text color hex (default #ffffff)",
				},
			},
			required: ["content", "startTime", "duration"],
		},
		async execute(args) {
			const startTimeTicks = ctx.convert.toTicks(args.startTime as number);
			const durationTicks = ctx.convert.toTicks(args.duration as number);
			if (startTimeTicks < 0)
				return { success: false, message: "startTime cannot be negative" };
			if (durationTicks <= 0)
				return { success: false, message: "duration must be positive" };

			const content = args.content as string;
			const textElement = buildTextElement({
				startTime: startTimeTicks,
				raw: {
					name: content.slice(0, 30),
					duration: durationTicks,
					params: {
						...DEFAULTS.text.element.params,
						content,
						fontSize:
							(args.fontSize as number) ??
							DEFAULTS.text.element.params.fontSize,
						color: (args.color as string) ?? DEFAULTS.text.element.params.color,
					},
				},
			});
			await ctx.editor().timeline.insertElement({
				element: textElement,
				placement: { mode: "auto", trackType: "text" },
			});
			return {
				success: true,
				message: `Added text "${textElement.name}" at ${args.startTime}s for ${args.duration}s`,
				undoable: true,
			};
		},
	};
}
