import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";

export function createDuplicateElementsTool(ctx: ToolContext): AgentTool {
	return {
		name: "duplicate_elements",
		annotations: EDIT_ANNOTATIONS,
		description:
			"Duplicate one or more elements on the timeline. Supports fuzzy ID.",
		parameters: {
			type: "object",
			properties: {
				elementIds: {
					type: "array",
					items: { type: "string" },
					description: "Element IDs to duplicate",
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
					message: `Elements not found: ${missing.join(", ")}`,
				};

			const located = resolved.filter(
				(r): r is NonNullable<typeof r> => r !== null,
			);
			const result = await ctx.editor().timeline.duplicateElements({
				elements: located.map((r) => ({
					trackId: r.track.id,
					elementId: r.element.id,
				})),
			});
			return {
				success: true,
				message: `Duplicated ${ids.length} element(s)`,
				data: { duplicated: result },
				undoable: true,
			};
		},
	};
}
