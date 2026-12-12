import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import type { TimelineElement } from "@/lib/timeline/types";
import type { ToolContext } from "../tool-context";

export function createSetElementVolumeTool(ctx: ToolContext): AgentTool {
	return {
		name: "set_element_volume",
		annotations: EDIT_ANNOTATIONS,
		description:
			"Set the volume of an audio or video element (0.0 to 1.0). Supports fuzzy ID.",
		parameters: {
			type: "object",
			properties: {
				elementId: {
					type: "string",
					description: "Element ID (full, 8-char prefix, or name)",
				},
				volume: { type: "number", description: "Volume from 0.0 to 1.0" },
			},
			required: ["elementId", "volume"],
		},
		async execute(args) {
			const resolved = ctx.resolve.element(args.elementId as string);
			if (!resolved)
				return {
					success: false,
					message: `Element "${args.elementId}" not found. Use get_timeline to see available elements.`,
				};

			const clamped = Math.max(0, Math.min(1, args.volume as number));
			await ctx.editor().timeline.updateElements({
				updates: [
					{
						trackId: resolved.track.id,
						elementId: resolved.element.id,
						patch: {
							params: { ...resolved.element.params, volume: clamped },
						} as Partial<TimelineElement>,
					},
				],
			});
			return {
				success: true,
				message: `Set volume of "${resolved.element.name}" to ${clamped}`,
				undoable: true,
			};
		},
	};
}
