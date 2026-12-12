#!/usr/bin/env node

/**
 * Convert TypeScript builtin template definitions to JSON files in public/templates/.
 *
 * Usage:
 *   node scripts/convert-templates.mjs
 *
 * Extracts all builtin templates via a bun subprocess (to resolve @/ aliases),
 * then writes each as a .rimt JSON file + registry.
 */

import { execSync } from "node:child_process";
import { mkdirSync, writeFileSync, unlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const WEB_DIR = join(ROOT, "apps", "web");
const OUTPUT_DIR = join(WEB_DIR, "public", "templates");

function slugify(name) {
	return name
		.replace(/[^a-zA-Z0-9-]/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")
		.toLowerCase();
}

// ---- Step 1: extract templates via subprocess ----

const extractScript = [
	'import { getAllBuiltinTemplates } from "./src/lib/templates/definitions";',
	"const templates = getAllBuiltinTemplates();",
	"const output = templates.map(t => ({",
	"  id: t.id, version: t.version, name: t.name, description: t.description,",
	"  thumbnail: t.thumbnail, tags: t.tags, category: t.category, level: t.level,",
	"  duration: t.duration, aspectRatio: t.aspectRatio, author: t.author,",
	"  params: t.params, scene: t.scene, elements: t.elements,",
	"  effectChain: t.effectChain, assets: t.assets,",
	"}));",
	"process.stdout.write(JSON.stringify(output));",
].join("\n");

const tmpFile = join(WEB_DIR, "_extract_templates.ts");
writeFileSync(tmpFile, extractScript);

console.log("Extracting templates from TypeScript definitions...");

let json;
try {
	json = execSync(`bun run ${tmpFile}`, {
		cwd: WEB_DIR,
		encoding: "utf-8",
		maxBuffer: 50 * 1024 * 1024,
	});
} catch (err) {
	console.error("Failed to extract templates via bun:", err.message);
	process.exit(1);
} finally {
	try {
		unlinkSync(tmpFile);
	} catch {}
}

const templates = JSON.parse(json);
console.log(`Found ${templates.length} templates.`);

// ---- Step 2: write JSON files ----

mkdirSync(OUTPUT_DIR, { recursive: true });

const registryEntries = [];

for (const template of templates) {
	const folderName = slugify(template.id);
	const folderPath = join(OUTPUT_DIR, folderName);
	mkdirSync(folderPath, { recursive: true });

	const rimetemplate = {
		manifest: {
			id: template.id,
			version: template.version,
			name: template.name,
			description: template.description,
			category: template.category,
			level: template.level,
			duration: template.duration,
			aspectRatio: template.aspectRatio,
			tags: template.tags,
			author: template.author,
			thumbnail: template.thumbnail,
		},
		params: template.params,
		scene: template.scene,
		elements: template.elements,
		effectChain: template.effectChain,
		assets: template.assets,
	};

	writeFileSync(
		join(folderPath, `${folderName}.rimt`),
		JSON.stringify(rimetemplate, null, 2),
	);

	registryEntries.push({ id: template.id, path: folderName });
}

const registry = { version: 1, templates: registryEntries };
writeFileSync(
	join(OUTPUT_DIR, "template-registry.json"),
	JSON.stringify(registry, null, 2),
);

console.log(`Done. Wrote ${templates.length} templates to ${OUTPUT_DIR}`);
