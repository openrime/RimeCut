import type { AgentTool } from "rimeagent";
import { READ_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";

export function createSearchTemplatesTool(ctx: ToolContext): AgentTool {
	return {
		name: "search_templates",
		annotations: READ_ANNOTATIONS,
		description:
			"Search available video templates. Returns matching templates with id, name, category, tags, duration, and aspect ratio. Use this before apply_template to find the right template.",
		parameters: {
			type: "object",
			properties: {
				query: {
					type: "string",
					description:
						"Search query (matches name, description, tags). Examples: 'intro', 'lower third', 'social media'",
				},
				category: {
					type: "string",
					description:
						"Filter by category: intro, outro, lower-third, title-card, social, text-animation, slideshow, background",
				},
				aspectRatio: {
					type: "string",
					description: "Filter by aspect ratio: 16:9, 9:16, 1:1, 4:5",
				},
			},
			required: ["query"],
		},
		async execute(args) {
			const query = args.query as string;
			const category = args.category as string | undefined;
			const aspectRatio = args.aspectRatio as string | undefined;

			const results = ctx
				.editor()
				.templates.searchTemplates(query, { category, aspectRatio });

			if (results.length === 0) {
				return {
					success: true,
					message: `No templates found for "${query}".`,
					data: { templates: [] },
				};
			}

			const summaries = results.map((t) => ({
				id: t.id,
				name: t.name,
				category: t.category,
				level: t.level,
				tags: t.tags,
				duration: `${t.duration}s`,
				aspectRatio: t.aspectRatio,
				description: t.description,
				paramCount: t.params.length,
			}));

			const lines = summaries.map(
				(s) =>
					`• ${s.name} (${s.id}) — ${s.category}, ${s.aspectRatio}, ${s.duration}, ${s.paramCount} editable params`,
			);

			return {
				success: true,
				message: `Found ${results.length} template(s):\n${lines.join("\n")}`,
				data: { templates: summaries },
			};
		},
	};
}
