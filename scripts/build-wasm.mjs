#!/usr/bin/env node
/**
 * Shared entry point for the open WASM crate and compatible private
 * aggregator crates selected with CLI paths.
 *
 * Why a script and not a plain `wasm-pack` shell line:
 *
 * 1. **SIMD distributions pass `--simd`** so compute-heavy kernels are
 *    auto-vectorized in wasm while the default build keeps broad compatibility.
 *
 * 2. Injecting via `RUSTFLAGS` on the command line collides with
 *    `rust/.cargo/config.toml`'s `[target.wasm32-unknown-unknown].rustflags`.
 *    Cargo picks EXACTLY ONE source (env wins, config gets dropped
 *    entirely), so setting env-side rustflags without merging
 *    `--cfg=web_sys_unstable_apis` back in silently breaks `web-sys`
 *    unstable APIs used elsewhere in the crate. The script does the
 *    merge in one place.
 *
 * 3. Post-build we assert the produced blob really carries the SIMD
 *    feature bit. Rustc's LLVM backend emits a `target_features` custom
 *    section listing every enabled feature as ASCII; `+simd128` shows
 *    up as the literal byte sequence "simd128". Grepping the blob for
 *    that substring is a robust, tool-free check that survives across
 *    wasm-pack / rustc / LLVM version bumps.
 *
 * Default builds omit SIMD so they load on the broadest browser baseline;
 * that path is what `bun run build:wasm` publishes to npm.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { argv, env, exit, platform } from "node:process";
import { ensurePinnedBun } from "./with-bun.mjs";

function readOption(name, fallback) {
	const index = argv.indexOf(name);
	if (index < 0) return fallback;
	const value = argv[index + 1];
	if (!value || value.startsWith("--")) {
		throw new Error(`${name} requires a value`);
	}
	return value;
}

const ENABLE_SIMD = argv.includes("--simd");
const FINAL_PKG_DIR = readOption("--final-pkg-dir", "rust/wasm/pkg");
const BUILD = {
	crateDir: readOption("--crate-dir", "rust/wasm"),
	outDir: readOption("--out-dir", "pkg"),
	outName: readOption("--out-name", null),
};
const PACKAGE_NAME = readOption("--package-name", null);
const WASM_ARTIFACT = join(FINAL_PKG_DIR, "rimecut_wasm_bg.wasm");
const PACKAGE_MANIFEST = join(FINAL_PKG_DIR, "package.json");

/**
 * Rustflags the wasm crate needs regardless of build mode.
 * Mirrors `rust/.cargo/config.toml` — kept in sync manually because any
 * env-side flags fully shadow the config entry.
 */
const BASE_RUSTFLAGS = ["--cfg=web_sys_unstable_apis"];

/** Extra rustflags enabled by `--simd`. */
const SIMD_RUSTFLAGS = ["-C", "target-feature=+simd128"];

function buildRustflags() {
	return ENABLE_SIMD ? [...BASE_RUSTFLAGS, ...SIMD_RUSTFLAGS] : BASE_RUSTFLAGS;
}

function buildWasmPackArgs() {
	const args = [
		"build",
		BUILD.crateDir,
		"--target",
		"bundler",
		"--out-dir",
		BUILD.outDir,
	];
	if (BUILD.outName) {
		args.push("--out-name", BUILD.outName);
	}
	return args;
}

function spawnWasmPack() {
	return new Promise((resolve, reject) => {
		// Windows resolves `wasm-pack` to `wasm-pack.exe` when installed via
		// `cargo install`; `.exe` is fine with `shell: false`. Keeping shell
		// off avoids quote-mangling of the rustflags separator.
		const useShell = platform === "win32";
		const child = spawn("wasm-pack", buildWasmPackArgs(), {
			stdio: "inherit",
			shell: useShell,
			env: {
				...env,
				// Prefer CARGO_ENCODED_RUSTFLAGS over RUSTFLAGS: 0x1f
				// separator sidesteps any parser weirdness around
				// spaces inside a flag value.
				CARGO_ENCODED_RUSTFLAGS: buildRustflags().join("\x1f"),
				// wasm-pack plugin/core builds are small; sccache's rustc
				// spawn under long Windows command lines (web-sys feature
				// lists) fails CREATE_PROCESS on the package runners.
				RUSTC_WRAPPER: "",
				CARGO_BUILD_RUSTC_WRAPPER: "",
			},
		});
		child.on("error", reject);
		child.on("exit", (code, signal) => {
			if (code === 0) resolve();
			else reject(new Error(`wasm-pack exited: code=${code} signal=${signal}`));
		});
	});
}

function assertSimdEmbedded() {
	if (!existsSync(WASM_ARTIFACT)) {
		throw new Error(
			`expected wasm artifact at ${WASM_ARTIFACT} after successful build`,
		);
	}
	const blob = readFileSync(WASM_ARTIFACT);
	// Rustc/LLVM emits enabled features as ASCII into the
	// `target_features` custom section. "simd128" appears there iff
	// the crate was compiled with `-C target-feature=+simd128`.
	const needle = Buffer.from("simd128", "utf8");
	if (blob.indexOf(needle) < 0) {
		throw new Error(
			[
				"wasm build does not embed '+simd128' in its target_features section.",
				"",
				"This means CARGO_ENCODED_RUSTFLAGS did not propagate to rustc, or the flag",
				"was silently dropped. Check that scripts/build-wasm.mjs was invoked",
				"with `--simd` and that no wrapping tool clobbered the environment.",
			].join("\n"),
		);
	}
	console.log(
		`ok: ${WASM_ARTIFACT} embeds +simd128 (${blob.byteLength} bytes total)`,
	);
}

/**
 * Vite resolves the generated directory as an npm package, so a successful
 * build must leave its manifest beside the generated modules.
 */
function assertPackageManifestPresent() {
	const manifest = PACKAGE_MANIFEST;
	if (!existsSync(manifest)) {
		throw new Error(
			[
				`wasm-pack reported success but ${manifest} is missing.`,
				"",
				"The generated modules exist but the npm manifest does not.",
				"Remove the stale `rust/wasm/pkg` directory and run `bun run build:wasm` again.",
			].join("\n"),
		);
	}
}

function normalizePackageName() {
	if (!PACKAGE_NAME) return;
	const manifest = JSON.parse(readFileSync(PACKAGE_MANIFEST, "utf8"));
	if (manifest.name === PACKAGE_NAME) return;
	manifest.name = PACKAGE_NAME;
	writeFileSync(PACKAGE_MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
}

/**
 * wasm-bindgen emits `wasm.__wbindgen_start();` in the bundler glue.
 * Runtimes that cannot ESM-import `.wasm` (Bun test processes) expose no
 * such export, so the unconditional call crashes module evaluation there.
 * Make the call optional: bundlers still run it, plain runtimes skip it
 * and consumers fall back to explicit instantiation.
 */
function makeStartCallOptional() {
	const glue = join(FINAL_PKG_DIR, "rimecut_wasm.js");
	if (!existsSync(glue)) return;
	const source = readFileSync(glue, "utf8");
	const patched = source.replace(
		/^wasm\.__wbindgen_start\(\);$/m,
		'if (typeof wasm.__wbindgen_start === "function") wasm.__wbindgen_start();',
	);
	if (patched !== source) writeFileSync(glue, patched);
}

async function refreshInstalledWasmPackage() {
	if (!existsSync("node_modules")) return;
	// Workspace copies can retain the previous blob after a local file-dependency update.
	for (const pkg of ["packages/media-telemetry", "packages/plugin-panorama"]) {
		const nested = join(pkg, "node_modules", "rimecut-wasm");
		if (existsSync(nested)) {
			rmSync(nested, { recursive: true, force: true });
		}
	}
	// Avoid --force: it races with running Vite/Tauri processes on Windows.
	const result = spawnSync(
		await ensurePinnedBun(),
		["install", "--frozen-lockfile"],
		{
			stdio: "inherit",
			shell: platform === "win32",
		},
	);
	if (result.status !== 0) {
		throw new Error(`bun install exited with status ${result.status}`);
	}
}

async function main() {
	// Keep package.json available while wasm-pack replaces generated modules.
	// Deleting it here made a running Vite server lose `rimecut-wasm` for the
	// full duration of every Rust build.
	await spawnWasmPack();
	assertPackageManifestPresent();
	normalizePackageName();
	makeStartCallOptional();
	await refreshInstalledWasmPackage();
	if (ENABLE_SIMD) assertSimdEmbedded();
}

main().catch((err) => {
	console.error(`build-wasm: ${err instanceof Error ? err.message : err}`);
	exit(1);
});
