import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import type { CreateTextElement } from "@/lib/timeline/types";
import { ZERO_MEDIA_TIME } from "@/lib/wasm";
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
			const textElement: CreateTextElement = {
				type: "text",
				name: content.slice(0, 30),
				startTime: startTimeTicks,
				duration: durationTicks,
				trimStart: ZERO_MEDIA_TIME,
				trimEnd: ZERO_MEDIA_TIME,
				params: {
					content,
					fontSize: (args.fontSize as number) ?? 15,
					fontFamily: "Inter",
					color: (args.color as string) ?? "#ffffff",
					"background.enabled": false,
					"background.color": "#000000",
					"background.cornerRadius": 0,
					"background.paddingX": 30,
					"background.paddingY": 42,
					"background.offsetX": 0,
					"background.offsetY": 0,
					textAlign: "center",
					fontWeight: "normal",
					fontStyle: "normal",
					textDecoration: "none",
					letterSpacing: 0,
					lineHeight: 1.2,
					"transform.scaleX": 1,
					"transform.scaleY": 1,
					"transform.positionX": 0.5,
					"transform.positionY": 0.5,
					"transform.rotate": 0,
					opacity: 1,
					blendMode: "normal",
				},
			};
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
