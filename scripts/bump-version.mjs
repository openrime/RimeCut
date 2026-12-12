#!/usr/bin/env node
import { readFileSync, writeFileSync, existsSync, readdirSync } from "fs";
import { resolve, dirname, relative, join } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "..");

const version = process.argv[2];
if (!version) {
	console.log(`Usage: node ${process.argv[1]} <version>

Bump all package versions across the monorepo.

Arguments:
  version   Semver version string (e.g. 0.2.0, 1.0.0-beta.1)

Targets updated:
  - apps/web/package.json
  - apps/tauri/package.json
  - apps/tauri/src-tauri/tauri.conf.json
  - apps/tauri/src-tauri/Cargo.toml
  - rust/wasm/Cargo.toml
  - rust/crates/**/Cargo.toml               (recursive, current and future rimeflow/*)

Examples:
  node ${process.argv[1]} 0.2.0
  node ${process.argv[1]} 1.0.0-rc.1`);
	process.exit(1);
}

if (!/^\d+\.\d+\.\d+(-[a-zA-Z0-9.]+)?$/.test(version)) {
	console.error(`Error: invalid semver version: ${version}`);
	console.error(
		"Expected format: MAJOR.MINOR.PATCH or MAJOR.MINOR.PATCH-prerelease",
	);
	process.exit(1);
}

function updateJson(file, key, value) {
	const abs = resolve(ROOT_DIR, file);
	if (!existsSync(abs)) {
		console.log(`  skip (not found): ${file}`);
		return;
	}
	const data = JSON.parse(readFileSync(abs, "utf8"));
	data[key] = value;
	writeFileSync(abs, JSON.stringify(data, null, 2) + "\n");
	console.log(`  updated: ${file} (${key} → ${value})`);
}

function updateCargoToml(file, value) {
	const abs = resolve(ROOT_DIR, file);
	if (!existsSync(abs)) {
		console.log(`  skip (not found): ${file}`);
		return;
	}
	let content = readFileSync(abs, "utf8");
	content = content.replace(/^version = "[^"]+"/m, `version = "${value}"`);
	writeFileSync(abs, content);
	console.log(`  updated: ${file} (version → ${value})`);
}

// Recursively yields every `Cargo.toml` under `startAbs` (a directory that
// hosts one or more Cargo packages, possibly nested one level deeper — e.g.
// `rust/crates/rimeflow/rimeflow-tracking/`). Cargo itself resolves nested
// members via the workspace `members` glob; this walker mirrors that shape
// so any future crate lands automatically. Depth cap = 3, which comfortably
// covers `<root>/<family>/<member>/Cargo.toml` layouts without recursing
// into any crate's own `src/`.
function walkCargoManifests(startAbs, maxDepth = 3) {
	const out = [];
	if (!existsSync(startAbs)) return out;
	const stack = [{ dir: startAbs, depth: 0 }];
	while (stack.length > 0) {
		const { dir, depth } = stack.pop();
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const childDir = join(dir, entry.name);
			const cargo = join(childDir, "Cargo.toml");
			if (existsSync(cargo)) {
				out.push(cargo);
			}
			if (depth + 1 < maxDepth) {
				stack.push({ dir: childDir, depth: depth + 1 });
			}
		}
	}
	return out;
}

console.log(`Bumping all versions to ${version}\n`);

console.log("[app package.json]");
updateJson("apps/web/package.json", "version", version);
updateJson("apps/tauri/package.json", "version", version);

console.log("\n[tauri.conf.json]");
updateJson("apps/tauri/src-tauri/tauri.conf.json", "version", version);

console.log("\n[Cargo.toml — app + wasm]");
updateCargoToml("apps/tauri/src-tauri/Cargo.toml", version);
updateCargoToml("rust/wasm/Cargo.toml", version);

console.log("\n[Cargo.toml — open-source crates]");
for (const abs of walkCargoManifests(resolve(ROOT_DIR, "rust/crates"))) {
	updateCargoToml(relative(ROOT_DIR, abs), version);
}

console.log(`\nDone. All versions set to ${version}`);
