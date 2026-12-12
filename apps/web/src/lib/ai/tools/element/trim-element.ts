import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";

export function createTrimElementTool(ctx: ToolContext): AgentTool {
	return {
		name: "trim_element",
		annotations: EDIT_ANNOTATIONS,
		description:
			"Trim an element's in/out points. trimStart/trimEnd in seconds (relative to media source). Optionally adjust startTime and duration.",
		parameters: {
			type: "object",
			properties: {
				elementId: {
					type: "string",
					description: "Element ID (full, 8-char prefix, or name)",
				},
				trimStart: {
					type: "number",
					description: "Trim start in seconds (from media beginning)",
				},
				trimEnd: {
					type: "number",
					description: "Trim end in seconds (from media end)",
				},
				startTime: {
					type: "number",
					description: "New start time in seconds (optional)",
				},
				duration: {
					type: "number",
					description: "New duration in seconds (optional)",
				},
			},
			required: ["elementId", "trimStart", "trimEnd"],
		},
		async execute(args) {
			const resolved = ctx.resolve.element(args.elementId as string);
			if (!resolved)
				return {
					success: false,
					message: `Element "${args.elementId}" not found.`,
				};

			const trimStartTicks = ctx.convert.toTicks(args.trimStart as number);
			const trimEndTicks = ctx.convert.toTicks(args.trimEnd as number);
			if (trimStartTicks < 0 || trimEndTicks < 0)
				return {
					success: false,
					message: "trimStart and trimEnd cannot be negative",
				};

			await ctx.editor().timeline.updateElementTrim({
				elementId: resolved.element.id,
				trimStart: trimStartTicks,
				trimEnd: trimEndTicks,
				startTime:
					args.startTime !== undefined
						? ctx.convert.toTicks(args.startTime as number)
						: undefined,
				duration:
					args.duration !== undefined
						? ctx.convert.toTicks(args.duration as number)
						: undefined,
			});
			return {
				success: true,
				message: `Trimmed "${resolved.element.name}" trimStart=${args.trimStart}s trimEnd=${args.trimEnd}s`,
				undoable: true,
			};
		},
	};
}
