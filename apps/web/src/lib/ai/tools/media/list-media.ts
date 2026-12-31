import type { AgentTool } from "rimeagent";
import { READ_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";

export function createListMediaTool(ctx: ToolContext): AgentTool {
	return {
		name: "list_media",
		annotations: READ_ANNOTATIONS,
		description:
			"List all media assets in the project library (videos, images, audio). Use this to discover available media before calling add_video or add_audio.",
		parameters: {
			type: "object",
			properties: {
				type: {
					type: "string",
					description:
						"Filter by type: video, image, audio (optional, lists all if omitted)",
				},
			},
			required: [],
		},
		async execute(args) {
			const editor = ctx.editor();
			let assets = editor.media.getAssets();

			if (args.type) {
				const filterType = (args.type as string).toLowerCase();
				assets = assets.filter((a) => a.type === filterType);
			}

			if (assets.length === 0) {
				return {
					success: true,
					message: args.type
						? `No ${args.type} assets in the media library.`
						: "Media library is empty.",
				};
			}

			const grouped = new Map<string, string[]>();
			for (const a of assets) {
				const list = grouped.get(a.type) ?? [];
				const info: string[] = [`"${a.name}" (${a.id})`];
				if (a.duration) info.push(`${a.duration.toFixed(1)}s`);
				if (a.width && a.height) info.push(`${a.width}x${a.height}`);
				if ((a.gps as { hasGps?: boolean } | undefined)?.hasGps) {
					info.push("GPS");
				}
				list.push(info.join(", "));
				grouped.set(a.type, list);
			}

			const lines: string[] = [`${assets.length} media assets:`];
			for (const [type, items] of grouped) {
				lines.push(`\n[${type}]`);
				items.forEach((item, i) => {
					lines.push(`  ${i + 1}. ${item}`);
				});
			}
			return { success: true, message: lines.join("\n") };
		},
	};
}
