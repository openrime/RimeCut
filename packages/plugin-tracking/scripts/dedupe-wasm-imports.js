#!/usr/bin/env node
/**
 * Deduplicate wasm-bindgen generated imports.
 * When multiple #[wasm_bindgen] types reference the same inline_js module,
 * wasm-bindgen generates duplicate import statements and object keys.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const wasmJsPath = resolve(__dirname, "../wasm/pkg/rimeflow_tracking.js");

let content = readFileSync(wasmJsPath, "utf8");

// Step 1: Remove duplicate import statements
const lines = content.split("\n");
const seenImports = new Map(); // path -> importName
const deduped = [];

for (const line of lines) {
	const importMatch = line.match(
		/^import\s+\*\s+as\s+(\w+)\s+from\s+"([^"]+)"/,
	);
	if (importMatch) {
		const [, importName, importPath] = importMatch;

		if (seenImports.has(importPath)) {
			const firstImportName = seenImports.get(importPath);
			console.log(
				`[dedupe] Removing duplicate import: ${importName} (keeping ${firstImportName})`,
			);
			continue; // Skip duplicate
		}
		seenImports.set(importPath, importName);
	}
	deduped.push(line);
}

content = deduped.join("\n");

// Step 2: Remove duplicate object keys in __wbg_get_imports return statement
// Match the return object and deduplicate its keys
content = content.replace(/(return \{[\s\S]*?\n {4}\};)/, (match) => {
	const lines = match.split("\n");
	const seenKeys = new Set();
	const filtered = [];

	for (const line of lines) {
		const keyMatch = line.match(/^\s+"([^"]+)":/);
		if (keyMatch) {
			const key = keyMatch[1];
			if (seenKeys.has(key)) {
				console.log(`[dedupe] Removing duplicate object key: ${key}`);
				continue;
			}
			seenKeys.add(key);
		}
		filtered.push(line);
	}

	return filtered.join("\n");
});

writeFileSync(wasmJsPath, content, "utf8");
console.log("[dedupe] Successfully deduplicated WASM imports");
