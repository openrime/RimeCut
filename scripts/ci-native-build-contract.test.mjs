import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);

test("public Cargo workspace contains no premium members", () => {
	const cargo = readFileSync(path.join(repositoryRoot, "Cargo.toml"), "utf8");
	assert.doesNotMatch(cargo, /premium[\\/]|rimecut-premium/i);
});

test("public package workspace contains no premium members", () => {
	const manifest = JSON.parse(
		readFileSync(path.join(repositoryRoot, "package.json"), "utf8"),
	);
	assert.deepEqual(manifest.workspaces, ["apps/*", "packages/*"]);
});
