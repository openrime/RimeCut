import migrations from "../schemas/provider-identity-migrations.json";

/** Historic persisted identities only; runtime registries register canonical IDs. */
export function normalizeProviderId(providerId: string): string {
	return Object.hasOwn(migrations, providerId)
		? migrations[providerId as keyof typeof migrations]
		: providerId;
}

/** Preserve opaque configuration and extensions; never mutate caller-owned state. */
export function normalizeProviderSelections<
	T extends Readonly<Record<string, { readonly providerId: string }>>,
>(providers: T): T {
	let normalized: Record<string, { readonly providerId: string }> | undefined;
	for (const [capability, selection] of Object.entries(providers)) {
		const providerId = normalizeProviderId(selection.providerId);
		if (providerId === selection.providerId) continue;
		normalized ??= { ...providers };
		normalized[capability] = { ...selection, providerId };
	}
	return normalized ? (normalized as T) : providers;
}

/** Representation migration, not an edit: revisions and payloads remain untouched. */
export function normalizeProviderDocument<
	T extends {
		readonly providers: Readonly<
			Record<string, { readonly providerId: string }>
		>;
	},
>(document: T): T {
	const providers = normalizeProviderSelections(document.providers);
	return providers === document.providers
		? document
		: { ...document, providers };
}
