import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);

test("public plugin producer does not reference premium workspace paths", () => {
	const source = readFileSync(
		path.join(repositoryRoot, "scripts", "ci-build-plugins.mjs"),
		"utf8",
	);
	assert.doesNotMatch(source, /premium|provider-native/i);
	assert.match(source, /public-plugins/);
});
