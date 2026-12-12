import type { PluginManifest } from "@rimecut/api";
import { validatePluginManifest } from "@rimecut/api";

export const DEFERRED_PLUGIN_IDS = new Set(["map-view"]);

/** Keep all providers in the foreground to preserve first-provider selection. */
export function planPluginActivation(
	manifests: readonly PluginManifest[],
	emptyProject: boolean,
	deferredCandidateIds: ReadonlySet<string> = new Set(),
): ReadonlySet<string> {
	const counts = new Map<string, number>();
	for (const { id } of manifests) counts.set(id, (counts.get(id) ?? 0) + 1);
	const deferred = new Set<string>();
	for (const manifest of manifests) {
		if (!validatePluginManifest(manifest).valid) continue;
		if (!DEFERRED_PLUGIN_IDS.has(manifest.id)) continue;
		const eligible =
			(manifest.activation === "empty-project-background" && emptyProject) ||
			manifest.activation === "after-editor-ready";
		const safe =
			deferredCandidateIds.has(manifest.id) &&
			eligible &&
			manifest.type === "content" &&
			!manifest.provides?.length &&
			(manifest.activation === "after-editor-ready" ||
				!manifest.requiresCapabilities?.length) &&
			(manifest.activation === "after-editor-ready" ||
				!manifest.requires?.length) &&
			counts.get(manifest.id) === 1 &&
			manifests.filter(({ id }) => id === manifest.id).length === 1;
		if (safe) deferred.add(manifest.id);
	}
	// A foreground feature may require a deferred feature. Move its full
	// transitive dependency closure back to the startup barrier.
	let changed = true;
	while (changed) {
		changed = false;
		for (const manifest of manifests) {
			if (deferred.has(manifest.id)) continue;
			for (const dependency of manifest.requires ?? []) {
				if (deferred.delete(dependency)) changed = true;
			}
		}
	}
	return deferred;
}
