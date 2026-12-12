import type { TemplateDefinition } from "./types";

export interface TemplatePackManifest {
	version: number;
	id: string;
	name: string;
	description: string;
	category: string;
	tags: string[];
	level: string;
	duration: number;
	aspectRatio: string;
	params: TemplateDefinition["params"];
	assets: TemplateDefinition["assets"];
	source: string;
	author?: string;
	license?: string;
	createdAt: string;
	minAppVersion?: string;
}

export function templateToManifest(
	template: TemplateDefinition,
): TemplatePackManifest {
	return {
		version: template.version,
		id: template.id,
		name: template.name,
		description: template.description,
		category: template.category,
		tags: template.tags,
		level: template.level,
		duration: template.duration,
		aspectRatio: template.aspectRatio,
		params: template.params,
		assets: template.assets,
		source: template.source,
		author: template.author,
		license: template.license,
		createdAt: template.createdAt,
		minAppVersion: template.minAppVersion,
	};
}

export function manifestToPartialTemplate(
	manifest: TemplatePackManifest,
): Omit<TemplateDefinition, "scene" | "thumbnail"> {
	return {
		id: manifest.id,
		version: manifest.version,
		name: manifest.name,
		description: manifest.description,
		tags: manifest.tags,
		category: manifest.category as TemplateDefinition["category"],
		level: manifest.level as TemplateDefinition["level"],
		duration: manifest.duration,
		aspectRatio: manifest.aspectRatio as TemplateDefinition["aspectRatio"],
		params: manifest.params,
		assets: manifest.assets,
		source: manifest.source as TemplateDefinition["source"],
		author: manifest.author,
		license: manifest.license,
		createdAt: manifest.createdAt,
		minAppVersion: manifest.minAppVersion,
	};
}
