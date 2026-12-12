import type {
	ProjectPatch,
	ProviderSet,
	SessionDescriptor,
} from "@rimecut/api/headless";

/** Provider commands publish every committed identity in one project patch.
 * Project only explicit selections; startup fallback never changes authored pins.
 * Removing a pin does not prove that its live lease disappeared.
 */
function projectCommittedProviderSelections(
	current: ProviderSet,
	patch: ProjectPatch,
): ProviderSet {
	const next = { ...current };
	for (const op of patch.ops) {
		if (op.op === "remove" || !op.path.startsWith("/providers/")) continue;
		const encoded = op.path.slice("/providers/".length);
		if (!encoded || encoded.includes("/")) continue;
		const selection = op.value;
		if (
			typeof selection !== "object" ||
			selection === null ||
			!("providerId" in selection) ||
			typeof selection.providerId !== "string" ||
			!("capabilityVersion" in selection) ||
			typeof selection.capabilityVersion !== "string"
		)
			continue;
		const capability = encoded.replaceAll("~1", "/").replaceAll("~0", "~");
		next[capability] = {
			...selection,
			providerId: selection.providerId,
			capabilityVersion: selection.capabilityVersion,
		};
	}
	return next;
}

export function projectCommittedProviderState(
	current: SessionDescriptor,
	patch: ProjectPatch,
): Pick<SessionDescriptor, "providers" | "providerResolution"> {
	const providers = projectCommittedProviderSelections(
		current.providers,
		patch,
	);
	const resolution = current.providerResolution;
	return {
		providers,
		providerResolution: resolution
			? {
					...resolution,
					providers: Object.fromEntries(
						Object.entries(resolution.providers).map(([capability, id]) => [
							capability,
							providers[capability]?.providerId ?? id,
						]),
					),
				}
			: undefined,
	};
}
