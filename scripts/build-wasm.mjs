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
 * that path is what `bun run build:wasm` publishes to npm. Pass `--if-missing`
 * to skip rebuilding when a complete package already exists, and
 * `--skip-install-refresh` when a `bun install` immediately follows.
 */

import { spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { argv, cwd as processCwd, env, exit, platform } from "node:process";
import { fileURLToPath } from "node:url";

export const DEFAULT_FINAL_PKG_DIR = "rust/wasm/pkg";
export const DEFAULT_CRATE_DIR = "rust/wasm";
export const DEFAULT_OUT_DIR = "pkg";
export const DEFAULT_OUT_NAME = "rimecut_wasm";

function readOption(args, name, fallback) {
	const index = args.indexOf(name);
	if (index < 0) return fallback;
	const value = args[index + 1];
	if (!value || value.startsWith("--")) {
		throw new Error(`${name} requires a value`);
	}
	return value;
}

export function parseBuildWasmOptions(args = argv.slice(2)) {
	return {
		enableSimd: args.includes("--simd"),
		ifMissing: args.includes("--if-missing"),
		skipInstallRefresh: args.includes("--skip-install-refresh"),
		finalPkgDir: readOption(args, "--final-pkg-dir", DEFAULT_FINAL_PKG_DIR),
		crateDir: readOption(args, "--crate-dir", DEFAULT_CRATE_DIR),
		outDir: readOption(args, "--out-dir", DEFAULT_OUT_DIR),
		outName: readOption(args, "--out-name", null),
		packageName: readOption(args, "--package-name", null),
	};
}

export function wasmPackagePaths(
	finalPkgDir = DEFAULT_FINAL_PKG_DIR,
	outName = null,
) {
	const stem = outName ?? DEFAULT_OUT_NAME;
	return {
		manifestPath: join(finalPkgDir, "package.json"),
		gluePath: join(finalPkgDir, `${stem}.js`),
		wasmPath: join(finalPkgDir, `${stem}_bg.wasm`),
	};
}

export function hasBuiltWasmPackage(
	finalPkgDir = DEFAULT_FINAL_PKG_DIR,
	{ outName = null, requireSimd = false } = {},
) {
	const { manifestPath, gluePath, wasmPath } = wasmPackagePaths(
		finalPkgDir,
		outName,
	);
	if (
		!existsSync(manifestPath) ||
		!existsSync(gluePath) ||
		!existsSync(wasmPath)
	) {
		return false;
	}
	let manifest;
	try {
		manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	} catch {
		return false;
	}
	if (
		!manifest ||
		typeof manifest !== "object" ||
		typeof manifest.name !== "string" ||
		manifest.name.trim().length === 0
	) {
		return false;
	}
	try {
		if (statSync(gluePath).size <= 0) return false;
		if (statSync(wasmPath).size <= 0) return false;
		if (requireSimd) {
			const blob = readFileSync(wasmPath);
			if (blob.indexOf(Buffer.from("simd128", "utf8")) < 0) {
				return false;
			}
		}
	} catch {
		return false;
	}
	return true;
}

export function assertWasmToolchainAvailable({
	spawnSyncImpl = spawnSync,
	platformName = platform,
	envVars = env,
} = {}) {
	const checkTool = (tool) => {
		let result = spawnSyncImpl(tool, ["--version"], {
			stdio: "ignore",
			shell: false,
			env: envVars,
		});
		if (platformName === "win32" && result.error?.code === "ENOENT") {
			result = spawnSyncImpl(tool, ["--version"], {
				stdio: "ignore",
				shell: true,
				env: envVars,
			});
		}
		return !result.error && result.status === 0;
	};
	const missing = [];
	if (!checkTool("rustc") || !checkTool("cargo")) {
		missing.push("Rust toolchain (rustc/cargo)");
	}
	if (!checkTool("wasm-pack")) {
		missing.push("wasm-pack");
	}
	if (missing.length > 0) {
		throw new Error(
			[
				`Missing required WASM build prerequisite(s): ${missing.join(", ")}.`,
				"First-time install builds rust/wasm/pkg and requires Rust (wasm32-unknown-unknown target) and wasm-pack:",
				"  1. Install Rust: https://rustup.rs",
				"  2. rustup target add wasm32-unknown-unknown",
				"  3. cargo install wasm-pack",
			].join("\n"),
		);
	}
}

/**
 * Rustflags the wasm crate needs regardless of build mode.
 * Mirrors `rust/.cargo/config.toml` — kept in sync manually because any
 * env-side flags fully shadow the config entry.
 */
const BASE_RUSTFLAGS = ["--cfg=web_sys_unstable_apis"];

/** Extra rustflags enabled by `--simd`. */
const SIMD_RUSTFLAGS = ["-C", "target-feature=+simd128"];

export function buildRustflags(enableSimd = false) {
	return enableSimd ? [...BASE_RUSTFLAGS, ...SIMD_RUSTFLAGS] : BASE_RUSTFLAGS;
}

export function buildWasmPackArgs({ crateDir, outDir, outName }) {
	const args = ["build", crateDir, "--target", "bundler", "--out-dir", outDir];
	if (outName) {
		args.push("--out-name", outName);
	}
	return args;
}

function spawnWasmPack(
	options,
	{
		cwd = processCwd(),
		envVars = env,
		platformName = platform,
		spawnImpl = spawn,
	} = {},
) {
	return new Promise((resolvePromise, reject) => {
		// Windows resolves `wasm-pack` to `wasm-pack.exe` when installed via
		// `cargo install`; `.exe` is fine with `shell: false`. Keeping shell
		// off on Unix avoids quote-mangling of the rustflags separator.
		const useShell = platformName === "win32";
		const child = spawnImpl("wasm-pack", buildWasmPackArgs(options), {
			cwd,
			stdio: "inherit",
			shell: useShell,
			env: {
				...envVars,
				// Prefer CARGO_ENCODED_RUSTFLAGS over RUSTFLAGS: 0x1f
				// separator sidesteps any parser weirdness around
				// spaces inside a flag value.
				CARGO_ENCODED_RUSTFLAGS: buildRustflags(options.enableSimd).join(
					"\x1f",
				),
				// wasm-pack plugin/core builds are small; sccache's rustc
				// spawn under long Windows command lines (web-sys feature
				// lists) fails CREATE_PROCESS on the package runners.
				RUSTC_WRAPPER: "",
				CARGO_BUILD_RUSTC_WRAPPER: "",
			},
		});
		child.on("error", reject);
		child.on("exit", (code, signal) => {
			if (code === 0) resolvePromise();
			else reject(new Error(`wasm-pack exited: code=${code} signal=${signal}`));
		});
	});
}

function assertSimdEmbedded(finalPkgDir, outName = null, log = console.log) {
	const { wasmPath } = wasmPackagePaths(finalPkgDir, outName);
	if (!existsSync(wasmPath)) {
		throw new Error(
			`expected wasm artifact at ${wasmPath} after successful build`,
		);
	}
	const blob = readFileSync(wasmPath);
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
	log(`ok: ${wasmPath} embeds +simd128 (${blob.byteLength} bytes total)`);
}

/**
 * Vite resolves the generated directory as an npm package, so a successful
 * build must leave its manifest beside the generated modules.
 */
function assertPackageManifestPresent(finalPkgDir) {
	const { manifestPath } = wasmPackagePaths(finalPkgDir);
	if (!existsSync(manifestPath)) {
		throw new Error(
			[
				`wasm-pack reported success but ${manifestPath} is missing.`,
				"",
				"The generated modules exist but the npm manifest does not.",
				"Remove the stale `rust/wasm/pkg` directory and run `bun run build:wasm` again.",
			].join("\n"),
		);
	}
}

function normalizePackageName(finalPkgDir, packageName) {
	if (!packageName) return;
	const { manifestPath } = wasmPackagePaths(finalPkgDir);
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	if (manifest.name === packageName) return;
	manifest.name = packageName;
	writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

/**
 * wasm-bindgen emits `wasm.__wbindgen_start();` in the bundler glue.
 * Runtimes that cannot ESM-import `.wasm` (Bun test processes) expose no
 * such export, so the unconditional call crashes module evaluation there.
 * Make the call optional: bundlers still run it, plain runtimes skip it
 * and consumers fall back to explicit instantiation.
 */
function makeStartCallOptional(finalPkgDir, outName = null) {
	const { gluePath } = wasmPackagePaths(finalPkgDir, outName);
	if (!existsSync(gluePath)) return;
	const source = readFileSync(gluePath, "utf8");
	const patched = source.replace(
		/^wasm\.__wbindgen_start\(\);$/m,
		'if (typeof wasm.__wbindgen_start === "function") wasm.__wbindgen_start();',
	);
	if (patched !== source) writeFileSync(gluePath, patched);
}

function cleanStaleNestedWasmCopies(cwd = processCwd()) {
	// Workspace copies can retain the previous blob after a local file-dependency update.
	for (const pkg of ["packages/media-telemetry", "packages/plugin-panorama"]) {
		const nested = join(cwd, pkg, "node_modules", "rimecut-wasm");
		if (existsSync(nested)) {
			rmSync(nested, { recursive: true, force: true });
		}
	}
}

async function refreshInstalledWasmPackage({
	cwd = processCwd(),
	ensurePinnedBunImpl,
	spawnSyncImpl = spawnSync,
} = {}) {
	const resolvePinnedBun =
		ensurePinnedBunImpl ?? (await import("./with-bun.mjs")).ensurePinnedBun;
	// Avoid --force: it races with running Vite/Tauri processes on Windows.
	const result = spawnSyncImpl(
		await resolvePinnedBun(),
		["install", "--frozen-lockfile"],
		{
			cwd,
			stdio: "inherit",
			shell: false,
		},
	);
	if (result.error) throw result.error;
	if (result.status !== 0) {
		throw new Error(`bun install exited with status ${result.status}`);
	}
}

export async function buildWasm(
	options = parseBuildWasmOptions(),
	{
		cwd = processCwd(),
		envVars = env,
		platformName = platform,
		log = console.log,
		assertWasmToolchainAvailableImpl = assertWasmToolchainAvailable,
		spawnWasmPackImpl = spawnWasmPack,
		refreshInstalledWasmPackageImpl = refreshInstalledWasmPackage,
	} = {},
) {
	const resolvedFinalPkgDir = resolve(cwd, options.finalPkgDir);
	if (
		options.ifMissing &&
		hasBuiltWasmPackage(resolvedFinalPkgDir, {
			outName: options.outName,
			requireSimd: options.enableSimd,
		})
	) {
		log(
			`build-wasm: ${options.finalPkgDir} already exists; skipping wasm-pack build.`,
		);
		return { built: false, skipped: true };
	}

	assertWasmToolchainAvailableImpl({ platformName, envVars });
	// Keep package.json available while wasm-pack replaces generated modules.
	// Deleting it here made a running Vite server lose `rimecut-wasm` for the
	// full duration of every Rust build.
	await spawnWasmPackImpl(options, { cwd, envVars, platformName });
	assertPackageManifestPresent(resolvedFinalPkgDir);
	normalizePackageName(resolvedFinalPkgDir, options.packageName);
	makeStartCallOptional(resolvedFinalPkgDir, options.outName);
	if (existsSync(join(cwd, "node_modules"))) {
		cleanStaleNestedWasmCopies(cwd);
		if (!options.skipInstallRefresh) {
			await refreshInstalledWasmPackageImpl({ cwd });
		}
	}
	if (options.enableSimd) {
		assertSimdEmbedded(resolvedFinalPkgDir, options.outName, log);
	}
	return { built: true, skipped: false };
}

const isMain = resolve(argv[1] ?? "") === fileURLToPath(import.meta.url);

if (isMain) {
	buildWasm(parseBuildWasmOptions()).catch((err) => {
		console.error(`build-wasm: ${err instanceof Error ? err.message : err}`);
		exit(1);
	});
}
