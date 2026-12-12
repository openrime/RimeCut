import type { MediaInspectorTab } from "@rimecut/api";

export function collectMediaInspectorTabs(
	contributions: readonly MediaInspectorTab[],
): MediaInspectorTab[] {
	return contributions.filter(
		(tab, index) =>
			contributions.findIndex((other) => other.id === tab.id) === index,
	);
}
/** A temporary fallback must never replace the user's preferred tab. */
export function effectiveMediaInspectorTab(
	tabs: readonly MediaInspectorTab[],
	preferred: string,
): MediaInspectorTab | undefined {
	return tabs.find((tab) => tab.id === preferred) ?? tabs[0];
}
