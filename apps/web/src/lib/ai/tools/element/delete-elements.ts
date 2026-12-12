import type { AgentTool } from "rimeagent";
import { APPROVAL_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";

export function createDeleteElementsTool(ctx: ToolContext): AgentTool {
	return {
		name: "delete_elements",
		annotations: APPROVAL_ANNOTATIONS,
		description:
			"Delete one or more elements from the timeline. Supports fuzzy ID matching.",
		parameters: {
			type: "object",
			properties: {
				elementIds: {
					type: "array",
					items: { type: "string" },
					description: "Array of element IDs (full, 8-char prefix, or name)",
				},
			},
			required: ["elementIds"],
		},
		async execute(args) {
			const ids = args.elementIds as string[];
			const resolved = ids.map((id) => ctx.resolve.element(id));
			const missing = ids.filter((_, i) => !resolved[i]);
			if (missing.length > 0)
				return {
					success: false,
					message: `Elements not found: ${missing.join(", ")}. Use get_timeline to see available elements.`,
				};

			const located = resolved.filter(
				(r): r is NonNullable<typeof r> => r !== null,
			);
			await ctx.editor().timeline.deleteElements({
				elements: located.map((r) => ({
					trackId: r.track.id,
					elementId: r.element.id,
				})),
			});
			return {
				success: true,
				message: `Deleted ${ids.length} element(s)`,
				undoable: true,
			};
		},
	};
}
