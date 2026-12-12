import type { AgentTool } from "rimeagent";
import { READ_ANNOTATIONS } from "../annotations";
import { effectsRegistry } from "@/lib/effects/registry";
import { EFFECT_CATEGORY_ORDER } from "@/lib/effects/types";
import type { EffectCategory } from "@/lib/effects/types";

export function createListEffectsTool(): AgentTool {
	return {
		name: "list_effects",
		annotations: READ_ANNOTATIONS,
		description:
			"List effects available for creation, grouped by category. Use this to discover valid types before calling add_effect.",
		parameters: { type: "object", properties: {}, required: [] },
		async execute() {
			const all = effectsRegistry.getDiscoverable();
			const grouped = new Map<EffectCategory, string[]>();
			for (const d of all) {
				const list = grouped.get(d.category) ?? [];
				list.push(`${d.name} (${d.type})`);
				grouped.set(d.category, list);
			}
			const lines: string[] = [`${all.length} effects available:`];
			for (const category of EFFECT_CATEGORY_ORDER) {
				const items = grouped.get(category);
				if (items) lines.push(`\n[${category}] ${items.join(", ")}`);
			}
			return { success: true, message: lines.join("\n") };
		},
	};
}
