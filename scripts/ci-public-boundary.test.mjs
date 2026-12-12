import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
test("optional ProviderSet evidence stays provider-agnostic in public", () => {
	const spec = readFileSync(
		path.join(
			repositoryRoot,
			"tests/ui_automation/specs/provider-set-windows.test.ts",
		),
		"utf8",
	);
	assert.match(spec, /RIMECUT_NATIVE_PLUGIN_ID/);
	assert.match(spec, /RIMECUT_NATIVE_PROVIDER_ID/);
	assert.doesNotMatch(spec, /org\.rimecut\.native-windows|rimecut-premium/i);
});

test("public source smoke runners use only the public checkout", () => {
	for (const relativePath of [
		"tests/ui_automation/run.sh",
		"tests/ui_automation/run-win.sh",
		"tests/ui_automation/run-win.ps1",
	]) {
		const runner = readFileSync(
			path.join(repositoryRoot, relativePath),
			"utf8",
		);
		assert.doesNotMatch(runner, /premium[\\/]|rimecut-premium/i, relativePath);
		assert.match(
			runner,
			/(?:bun(?:\.exe)?[\s\"&]+run[\s\",]+dev:tauri|-ArgumentList\s+"run","dev:tauri")/i,
			relativePath,
		);
		assert.doesNotMatch(
			runner,
			/(?:\|\||retrying)[\s\S]{0,80}bun install(?! --frozen-lockfile)/i,
			relativePath,
		);
	}
});

test("Windows source smoke verifies downloaded runtime without PowerShell modules", () => {
	const runner = readFileSync(
		path.join(repositoryRoot, "tests/ui_automation/run-win.ps1"),
		"utf8",
	);
	assert.match(runner, /function Get-Sha256FileHash/);
	assert.match(
		runner,
		/\[System\.Security\.Cryptography\.SHA256\]::Create\(\)/,
	);
	assert.doesNotMatch(runner, /Get-FileHash/);
});

test("source smoke runners allow an explicit external fixture root", () => {
	for (const relativePath of [
		"tests/ui_automation/run.sh",
		"tests/ui_automation/run-win.sh",
		"tests/ui_automation/run-win.ps1",
	]) {
		const runner = readFileSync(
			path.join(repositoryRoot, relativePath),
			"utf8",
		);
		assert.match(runner, /RIMECUT_E2E_FIXTURES/);
		assert.match(runner, /RIMECUT_EXTERNAL_FIXTURE_ROOT/);
	}
});

test("GitHub CI gates public checks on the portable WASM and plugin build", () => {
	const workflow = Bun.YAML.parse(
		readFileSync(
			path.join(repositoryRoot, ".github/workflows/ci.yml"),
			"utf8",
		),
	);
	assert.deepEqual(workflow.jobs.portable.needs, ["build-wasm", "build-plugins"]);
	assert.ok(
		workflow.jobs["build-wasm"].steps.some(
			(step) => step.run === "node scripts/build-wasm.mjs",
		),
	);
});

test("public tracking framework owns no native tracking artifact", () => {
	const manifest = JSON.parse(
		readFileSync(
			path.join(repositoryRoot, "packages/plugin-tracking/package.json"),
			"utf8",
		),
	);
	assert.equal(manifest["rimecut-native"], undefined);
	assert.equal(manifest.scripts["build:native"], undefined);
	assert.ok(!manifest["rimecut-rust"].packages.includes("rimeflow-tracking-tauri"));
	const cargoWorkspace = readFileSync(
		path.join(repositoryRoot, "Cargo.toml"),
		"utf8",
	);
	assert.doesNotMatch(cargoWorkspace, /rimeflow-tracking-tauri/);
});
