import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";

export function createSplitElementTool(ctx: ToolContext): AgentTool {
	return {
		name: "split_element",
		annotations: EDIT_ANNOTATIONS,
		description:
			"Split a timeline element at a specific time (seconds). Use element ID, 8-char prefix, or name.",
		parameters: {
			type: "object",
			properties: {
				elementId: {
					type: "string",
					description: "Element ID (full, 8-char prefix, or name)",
				},
				time: { type: "number", description: "Time in seconds to split at" },
			},
			required: ["elementId", "time"],
		},
		async execute(args) {
			const resolved = ctx.resolve.element(args.elementId as string);
			if (!resolved)
				return {
					success: false,
					message: `Element "${args.elementId}" not found. Use get_timeline to see available elements.`,
				};

			if (resolved.element.type === "template-clip") {
				return {
					success: false,
					message: `Cannot split a template-clip element. Use trim_element to adjust its in/out points, or double-click it to enter the inner scene for editing.`,
				};
			}

			const ticks = ctx.convert.toTicks(args.time as number);
			const elStart = resolved.element.startTime;
			const elEnd = elStart + resolved.element.duration;
			if (ticks <= elStart || ticks >= elEnd)
				return {
					success: false,
					message: `Split time ${args.time}s is outside element range ${ctx.convert.toSeconds(elStart)}s ~ ${ctx.convert.toSeconds(elEnd)}s`,
				};

			const result = await ctx.editor().timeline.splitElements({
				elements: [
					{ trackId: resolved.track.id, elementId: resolved.element.id },
				],
				splitTime: ticks,
			});
			return {
				success: true,
				message: `Split "${resolved.element.name}" at ${args.time}s`,
				data: { newElements: result },
				undoable: true,
			};
		},
	};
}
