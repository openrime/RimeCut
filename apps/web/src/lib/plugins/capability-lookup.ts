/**
 * Runtime `CapabilityLookup` factory. Wraps a `CapabilityRegistry` with a
 * per-request resolver (project lock + profile choice), matching the
 * priority order in docs/rimecut-refactor.md §5.2:
 *
 *   1. Project-lock lookup (via the resolver, injected by the host)
 *   2. Profile choice (via the resolver, injected by the host)
 *   3. With no explicit choice, the first registered implementation.
 *   4. An unavailable explicit choice returns undefined with a diagnostic;
 *      atomic pipeline fallback belongs to ProviderSet resolution.
 */
import type { CapabilityImplementation, CapabilityLookup } from "@rimecut/api";
import type { CapabilityRegistry } from "./capability-registry";

export interface CapabilityLookupResolver {
	/**
	 * Return the preferred providerId for the given capability id, or
	 * undefined to defer to the first-registered fallback. Called every
	 * `get()`; callers cache upstream if resolution is expensive.
	 */
	resolve(capability: string): string | undefined;
}

const identityResolver: CapabilityLookupResolver = {
	resolve: () => undefined,
};

export function buildCapabilityLookup(
	registry: CapabilityRegistry,
	resolver: CapabilityLookupResolver = identityResolver,
): CapabilityLookup {
	const unavailable = new Map<string, string>();
	return {
		get<K extends string>(
			capability: K,
		): CapabilityImplementation<K> | undefined {
			const preferred = resolver.resolve(capability);
			if (preferred) {
				const selected = registry.get(capability, preferred);
				if (!selected) {
					if (unavailable.get(capability) !== preferred) {
						console.warn(
							`[capability] preferred provider unavailable: ${capability}=${preferred}`,
						);
						unavailable.set(capability, preferred);
					}
					return undefined;
				}
				unavailable.delete(capability);
				return selected.provider.implementation as CapabilityImplementation<K>;
			}
			unavailable.delete(capability);
			return registry.getProviders(capability)[0]?.provider.implementation as
				| CapabilityImplementation<K>
				| undefined;
		},
		getAll<K extends string>(
			capability: K,
		): readonly CapabilityImplementation<K>[] {
			return registry
				.getProviders(capability)
				.map(
					(entry) =>
						entry.provider.implementation as CapabilityImplementation<K>,
				);
		},

		list() {
			return registry
				.listCapabilities()
				.filter((entry) => entry.providers.length > 0)
				.map((entry) => entry.capability);
		},
	};
}
