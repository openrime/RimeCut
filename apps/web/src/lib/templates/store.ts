import type {
	TemplateDefinition,
	TemplateFilter,
	TemplateCategory,
} from "./types";

export class TemplateStore {
	private builtinTemplates = new Map<string, TemplateDefinition>();
	private userTemplates = new Map<string, TemplateDefinition>();
	private remoteCache = new Map<string, TemplateDefinition>();

	register(template: TemplateDefinition): void {
		switch (template.source) {
			case "builtin":
				this.builtinTemplates.set(template.id, template);
				break;
			case "community":
				this.userTemplates.set(template.id, template);
				break;
			case "remote":
				this.remoteCache.set(template.id, template);
				break;
		}
	}

	unregister(id: string): void {
		this.builtinTemplates.delete(id);
		this.userTemplates.delete(id);
		this.remoteCache.delete(id);
	}

	get(id: string): TemplateDefinition | null {
		return (
			this.builtinTemplates.get(id) ??
			this.userTemplates.get(id) ??
			this.remoteCache.get(id) ??
			null
		);
	}

	getAll(): TemplateDefinition[] {
		return [
			...this.builtinTemplates.values(),
			...this.userTemplates.values(),
			...this.remoteCache.values(),
		];
	}

	query(filter: TemplateFilter): TemplateDefinition[] {
		let results = this.getAll();

		if (filter.category) {
			results = results.filter((t) => t.category === filter.category);
		}

		if (filter.level) {
			results = results.filter((t) => t.level === filter.level);
		}

		if (filter.aspectRatio) {
			results = results.filter((t) => t.aspectRatio === filter.aspectRatio);
		}

		if (filter.source) {
			results = results.filter((t) => t.source === filter.source);
		}

		if (filter.tags && filter.tags.length > 0) {
			const filterTags = new Set(filter.tags.map((t) => t.toLowerCase()));
			results = results.filter((t) =>
				t.tags.some((tag) => filterTags.has(tag.toLowerCase())),
			);
		}

		if (filter.search) {
			const query = filter.search.toLowerCase();
			results = results.filter(
				(t) =>
					t.name.toLowerCase().includes(query) ||
					t.description.toLowerCase().includes(query) ||
					t.tags.some((tag) => tag.toLowerCase().includes(query)),
			);
		}

		return results;
	}

	getCategories(): TemplateCategory[] {
		const categories = new Set<TemplateCategory>();
		for (const t of this.getAll()) {
			categories.add(t.category);
		}
		return [...categories];
	}

	getTags(): string[] {
		const tags = new Set<string>();
		for (const t of this.getAll()) {
			for (const tag of t.tags) {
				tags.add(tag);
			}
		}
		return [...tags].sort();
	}

	getUserTemplates(): TemplateDefinition[] {
		return [...this.userTemplates.values()];
	}

	getBuiltinTemplates(): TemplateDefinition[] {
		return [...this.builtinTemplates.values()];
	}
}
