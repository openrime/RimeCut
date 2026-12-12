import type { ProviderLock } from "@rimecut/api";
import { normalizeProviderSelections } from "@rimecut/api/shared";

export type ProjectProviderSelectionMap = Readonly<
	Record<string, ProviderLock>
>;
export type ProfileProviderSelectionMap = Readonly<Record<string, string>>;

export function resolveProviderSelection({
	capability,
	project,
	profile,
}: {
	readonly capability: string;
	readonly project: ProjectProviderSelectionMap;
	readonly profile: ProfileProviderSelectionMap;
}): string | undefined {
	return project[capability]?.providerId ?? profile[capability];
}

export function updateProjectProviderSelection({
	providers,
	capability,
	providerId,
}: {
	readonly providers: ProjectProviderSelectionMap;
	readonly capability: string;
	readonly providerId: string | null;
}): ProjectProviderSelectionMap {
	const next = { ...providers };
	if (providerId === null) delete next[capability];
	else next[capability] = { providerId, capabilityVersion: "v1" };
	return normalizeProviderSelections(next);
}
