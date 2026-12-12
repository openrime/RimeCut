import type { AgentTool } from "rimeagent";
import { READ_ANNOTATIONS } from "../annotations";
import {
	LUT_CATALOG,
	LUT_CATEGORY_ORDER,
	LUT_CATEGORY_LABELS,
} from "@/lib/luts/catalog";

export function createListLutsTool(): AgentTool {
	return {
		name: "list_luts",
		annotations: READ_ANNOTATIONS,
		description:
			"List all available LUT (Look-Up Table) color grading presets organized by category. Use this to discover LUT names before calling add_lut.",
		parameters: {
			type: "object",
			properties: {
				category: {
					type: "string",
					description:
						"Filter by category: apple, bw, color, fujifilm, picturefx, pixelmator (optional, lists all if omitted)",
				},
			},
			required: [],
		},
		async execute(args) {
			let luts = LUT_CATALOG;
			if (args.category) {
				const cat = (args.category as string).toLowerCase();
				luts = luts.filter((l) => l.category === cat);
				if (luts.length === 0)
					return {
						success: false,
						message: `Unknown category "${args.category}". Available: ${LUT_CATEGORY_ORDER.join(", ")}`,
					};
			}
			const grouped = new Map<string, string[]>();
			for (const l of luts) {
				const key = LUT_CATEGORY_LABELS[l.category];
				const list = grouped.get(key) ?? [];
				list.push(l.name);
				grouped.set(key, list);
			}
			const lines: string[] = [`${luts.length} LUTs available:`];
			for (const [cat, items] of grouped) {
				lines.push(`\n[${cat}] ${items.join(", ")}`);
			}
			return { success: true, message: lines.join("\n") };
		},
	};
}
