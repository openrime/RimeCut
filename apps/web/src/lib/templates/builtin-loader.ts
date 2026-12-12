import type { TemplateDefinition } from "./types";

interface TemplateRegistryEntry {
	id: string;
	path: string;
}

interface TemplateRegistry {
	version: number;
	templates: TemplateRegistryEntry[];
}

export async function loadBuiltinTemplates(): Promise<TemplateDefinition[]> {
	try {
		const registryResponse = await fetch("/templates/template-registry.json");
		if (!registryResponse.ok) return [];

		const registry: TemplateRegistry = await registryResponse.json();
		if (!registry.templates?.length) return [];

		const results = await Promise.allSettled(
			registry.templates.map(async (entry) => {
				const response = await fetch(
					`/templates/${entry.path}/${entry.path}.rimt`,
				);
				if (!response.ok) return null;
				const data = await response.json();
				return {
					...data.manifest,
					params: data.params ?? [],
					scene: data.scene,
					elements: data.elements,
					effectChain: data.effectChain,
					assets: data.assets ?? [],
					id: entry.id,
					source: "builtin" as const,
					basePath: `/templates/${entry.path}`,
				} as TemplateDefinition;
			}),
		);

		return results
			.filter(
				(r): r is PromiseFulfilledResult<TemplateDefinition | null> =>
					r.status === "fulfilled",
			)
			.map((r) => r.value)
			.filter((t): t is TemplateDefinition => t !== null);
	} catch {
		return [];
	}
}
