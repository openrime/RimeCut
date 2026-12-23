import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	assertWasmToolchainAvailable,
	buildWasm,
	hasBuiltWasmPackage,
	parseBuildWasmOptions,
} from "./build-wasm.mjs";

function makeTempDir(prefix = "rimecut-build-wasm-") {
	return mkdtempSync(join(tmpdir(), prefix));
}

function writeValidWasmPkg(
	pkgDir,
	{
		name = "rimecut-wasm",
		outName = "rimecut_wasm",
		glue = "import * as wasm from './rimecut_wasm_bg.wasm';\nwasm.__wbindgen_start();\n",
		wasmBytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
	} = {},
) {
	mkdirSync(pkgDir, { recursive: true });
	writeFileSync(
		join(pkgDir, "package.json"),
		`${JSON.stringify({ name, version: "0.1.15" }, null, 2)}\n`,
	);
	writeFileSync(join(pkgDir, `${outName}.js`), glue);
	writeFileSync(join(pkgDir, `${outName}_bg.wasm`), wasmBytes);
}

test("parseBuildWasmOptions parses --if-missing and --skip-install-refresh flags", () => {
	const parsed = parseBuildWasmOptions([
		"--if-missing",
		"--skip-install-refresh",
		"--simd",
		"--final-pkg-dir",
		"custom/pkg",
		"--out-name",
		"custom_wasm",
	]);
	assert.equal(parsed.ifMissing, true);
	assert.equal(parsed.skipInstallRefresh, true);
	assert.equal(parsed.enableSimd, true);
	assert.equal(parsed.finalPkgDir, "custom/pkg");
	assert.equal(parsed.outName, "custom_wasm");
});

test("hasBuiltWasmPackage validates presence and completeness of rust/wasm/pkg", () => {
	const dir = makeTempDir();
	try {
		const pkgDir = join(dir, "rust", "wasm", "pkg");
		assert.equal(hasBuiltWasmPackage(pkgDir), false, "missing directory");

		mkdirSync(pkgDir, { recursive: true });
		assert.equal(hasBuiltWasmPackage(pkgDir), false, "empty directory");

		writeFileSync(join(pkgDir, "package.json"), "{not-json");
		writeFileSync(join(pkgDir, "rimecut_wasm.js"), "export {};");
		writeFileSync(join(pkgDir, "rimecut_wasm_bg.wasm"), Buffer.from([1, 2, 3]));
		assert.equal(hasBuiltWasmPackage(pkgDir), false, "invalid manifest JSON");

		writeValidWasmPkg(pkgDir, { wasmBytes: Buffer.alloc(0) });
		assert.equal(hasBuiltWasmPackage(pkgDir), false, "empty wasm binary");

		writeValidWasmPkg(pkgDir);
		assert.equal(hasBuiltWasmPackage(pkgDir), true, "complete package");
		assert.equal(
			hasBuiltWasmPackage(pkgDir, { requireSimd: true }),
			false,
			"non-SIMD blob fails requireSimd",
		);

		writeValidWasmPkg(pkgDir, {
			wasmBytes: Buffer.concat([
				Buffer.from([0x00, 0x61, 0x73, 0x6d]),
				Buffer.from("simd128", "utf8"),
			]),
		});
		assert.equal(
			hasBuiltWasmPackage(pkgDir, { requireSimd: true }),
			true,
			"SIMD blob satisfies requireSimd",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("buildWasm --if-missing skips toolchain check, wasm-pack and refresh when pkg exists", async () => {
	const dir = makeTempDir();
	try {
		const pkgDir = join(dir, "rust", "wasm", "pkg");
		writeValidWasmPkg(pkgDir);
		let toolchainChecked = false;
		let wasmPackCalled = false;
		let refreshed = false;
		const logs = [];

		const result = await buildWasm(parseBuildWasmOptions(["--if-missing"]), {
			cwd: dir,
			log: (line) => logs.push(line),
			assertWasmToolchainAvailableImpl: () => {
				toolchainChecked = true;
			},
			spawnWasmPackImpl: async () => {
				wasmPackCalled = true;
			},
			refreshInstalledWasmPackageImpl: async () => {
				refreshed = true;
			},
		});

		assert.deepEqual(result, { built: false, skipped: true });
		assert.equal(toolchainChecked, false);
		assert.equal(wasmPackCalled, false);
		assert.equal(refreshed, false);
		assert.ok(logs.some((line) => line.includes("skipping wasm-pack build")));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("buildWasm --if-missing builds and patches pkg when missing", async () => {
	const dir = makeTempDir();
	try {
		const pkgDir = join(dir, "rust", "wasm", "pkg");
		let toolchainChecked = false;
		let wasmPackCalled = false;
		let refreshed = false;

		const result = await buildWasm(parseBuildWasmOptions(["--if-missing"]), {
			cwd: dir,
			assertWasmToolchainAvailableImpl: () => {
				toolchainChecked = true;
			},
			spawnWasmPackImpl: async () => {
				wasmPackCalled = true;
				writeValidWasmPkg(pkgDir);
			},
			refreshInstalledWasmPackageImpl: async () => {
				refreshed = true;
			},
		});

		assert.deepEqual(result, { built: true, skipped: false });
		assert.equal(toolchainChecked, true);
		assert.equal(wasmPackCalled, true);
		assert.equal(refreshed, false, "no node_modules so refresh is skipped");
		const glue = readFileSync(join(pkgDir, "rimecut_wasm.js"), "utf8");
		assert.match(glue, /typeof wasm\.__wbindgen_start === "function"/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("buildWasm without --if-missing always rebuilds even when pkg already exists", async () => {
	const dir = makeTempDir();
	try {
		const pkgDir = join(dir, "rust", "wasm", "pkg");
		writeValidWasmPkg(pkgDir);
		let wasmPackCalled = false;

		const result = await buildWasm(parseBuildWasmOptions([]), {
			cwd: dir,
			assertWasmToolchainAvailableImpl: () => {},
			spawnWasmPackImpl: async () => {
				wasmPackCalled = true;
			},
			refreshInstalledWasmPackageImpl: async () => {},
		});

		assert.deepEqual(result, { built: true, skipped: false });
		assert.equal(wasmPackCalled, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("buildWasm --skip-install-refresh cleans stale nested copies without running bun install", async () => {
	const dir = makeTempDir();
	try {
		const pkgDir = join(dir, "rust", "wasm", "pkg");
		mkdirSync(join(dir, "node_modules"), { recursive: true });
		const staleCopy = join(
			dir,
			"packages",
			"plugin-panorama",
			"node_modules",
			"rimecut-wasm",
		);
		mkdirSync(staleCopy, { recursive: true });
		writeFileSync(join(staleCopy, "stale.txt"), "old");

		let refreshed = false;
		await buildWasm(parseBuildWasmOptions(["--skip-install-refresh"]), {
			cwd: dir,
			assertWasmToolchainAvailableImpl: () => {},
			spawnWasmPackImpl: async () => {
				writeValidWasmPkg(pkgDir);
			},
			refreshInstalledWasmPackageImpl: async () => {
				refreshed = true;
			},
		});

		assert.equal(existsSync(staleCopy), false);
		assert.equal(refreshed, false);

		// Without --skip-install-refresh, install refresh runs when node_modules exists.
		await buildWasm(parseBuildWasmOptions([]), {
			cwd: dir,
			assertWasmToolchainAvailableImpl: () => {},
			spawnWasmPackImpl: async () => {
				writeValidWasmPkg(pkgDir);
			},
			refreshInstalledWasmPackageImpl: async () => {
				refreshed = true;
			},
		});
		assert.equal(refreshed, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("assertWasmToolchainAvailable reports missing Rust or wasm-pack prerequisites", () => {
	assert.throws(
		() =>
			assertWasmToolchainAvailable({
				spawnSyncImpl: (tool) =>
					tool === "wasm-pack"
						? { status: 1, error: new Error("ENOENT") }
						: { status: 0 },
			}),
		/wasm-pack[\s\S]*First-time install[\s\S]*wasm32-unknown-unknown/,
	);

	assert.throws(
		() =>
			assertWasmToolchainAvailable({
				spawnSyncImpl: (tool) =>
					tool === "rustc" ? { status: 1 } : { status: 0 },
			}),
		/Rust toolchain \(rustc\/cargo\)[\s\S]*First-time install/,
	);

	assert.doesNotThrow(() =>
		assertWasmToolchainAvailable({
			spawnSyncImpl: () => ({ status: 0 }),
		}),
	);
});
