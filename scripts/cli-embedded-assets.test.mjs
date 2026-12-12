import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile, unlink } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");
test("embedded build rejects missing loader, bindings, and declared snippets", async () => {
	const base = path.join(root, ".thinkrail/context/_work");
	await mkdir(base, { recursive: true });
	const dir = await mkdtemp(path.join(base, "embedded-build-"));
	const exe = path.join(
		dir,
		process.platform === "win32" ? "builder.exe" : "builder",
	);
	const compile = spawnSync(
		"rustc",
		[
			"--edition=2021",
			path.join(root, "rust/crates/rimecut-cli/build.rs"),
			"-o",
			exe,
		],
		{ encoding: "utf8" },
	);
	assert.equal(compile.status, 0, compile.stderr);
	const bundle = path.join(dir, "bundle");
	const names = [
		"index.html",
		"export-bundle.js",
		"vendor/rimecut-wasm/rimecut_wasm_bg.wasm",
		"vendor/rimecut-wasm/rimecut_wasm.js",
		"vendor/rimecut-wasm/rimecut_wasm_bg.js",
		"vendor/rimecut-wasm/snippets/test/inline0.js",
	];
	for (const name of names) {
		await mkdir(path.dirname(path.join(bundle, name)), { recursive: true });
		await writeFile(path.join(bundle, name), "fixture");
	}
	await writeFile(
		path.join(bundle, "embed-assets.txt"),
		`${names.join("\n")}\n`,
	);
	const run = () =>
		spawnSync(exe, [], {
			encoding: "utf8",
			env: { ...process.env, OUT_DIR: dir, RIMECUT_CLI_EXPORT_BUNDLE: bundle },
		});
	assert.equal(run().status, 0);
	for (const name of names.slice(3)) {
		await unlink(path.join(bundle, name));
		const result = run();
		assert.notEqual(result.status, 0, `accepted missing ${name}`);
		assert.ok(result.stderr.includes(name), result.stderr);
		await writeFile(path.join(bundle, name), "fixture");
	}
});
