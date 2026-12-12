import type { AgentTool } from "rimeagent";
import { READ_ANNOTATIONS } from "../annotations";
import { transitionsRegistry } from "@/lib/transitions";

export function createListTransitionsTool(): AgentTool {
	return {
		name: "list_transitions",
		annotations: READ_ANNOTATIONS,
		description:
			"List all available transition effects with their type keys, display names, and categories. Use this to discover valid transition types before calling add_transition.",
		parameters: { type: "object", properties: {}, required: [] },
		async execute() {
			const all = transitionsRegistry.getAll();
			const grouped = new Map<string, string[]>();
			for (const d of all) {
				const list = grouped.get(d.category) ?? [];
				list.push(`${d.name} (${d.type})`);
				grouped.set(d.category, list);
			}
			const lines: string[] = [`${all.length} transitions available:`];
			for (const [cat, items] of grouped) {
				lines.push(`\n[${cat}] ${items.join(", ")}`);
			}
			return { success: true, message: lines.join("\n") };
		},
	};
}
