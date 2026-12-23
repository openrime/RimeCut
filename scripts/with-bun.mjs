#!/usr/bin/env node
// Boots the pinned Bun version used to generate bun.lock.
//
// CI hosts and Docker images carry whatever Bun was current at image build
// time (currently 1.3.14), but bun.lock was generated with Bun 1.2.x and
// Bun 1.3's frozen-lockfile check re-resolves caret ranges, rejecting the
// lock. This script downloads the pinned version once into the CI cache and
// execs the requested command with it.
//
// For workspace `bun install` commands, it also ensures `rust/wasm/pkg`
// exists first by running `scripts/build-wasm.mjs --skip-install-refresh`
// when missing, and skips building WASM when the generated package already
// exists.
//
// Usage: node scripts/with-bun.mjs <command> [args...]
// When <command> is "bun", it is replaced with the pinned binary.

import { spawnSync } from "node:child_process";
import {
	chmodSync,
	constants,
	existsSync,
	mkdirSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { arch, env, platform } from "node:process";
import { fileURLToPath } from "node:url";
import { DEFAULT_FINAL_PKG_DIR, hasBuiltWasmPackage } from "./build-wasm.mjs";

export const PINNED_BUN_VERSION = "1.2.18";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const BUN_GLOBAL_VALUE_FLAGS = new Set([
	"--cwd",
	"--config",
	"-c",
	"--env-file",
	"--preload",
	"-r",
	"--define",
	"-d",
	"--loader",
	"-l",
	"--tsconfig-override",
	"--conditions",
	"--extension-order",
	"--jsx-factory",
	"--jsx-fragment",
	"--jsx-import-source",
	"--jsx-runtime",
	"--main-fields",
	"--origin",
	"--port",
	"--inspect",
	"--inspect-brk",
	"--inspect-wait",
	"--backend",
	"--cache-dir",
	"--registry",
	"--cafile",
	"--ca",
	"--filter",
]);

function bunPackageName() {
	if (platform === "win32") return "@oven/bun-windows-x64";
	if (platform === "darwin") {
		return arch === "arm64"
			? "@oven/bun-darwin-aarch64"
			: "@oven/bun-darwin-x64";
	}
	return "@oven/bun-linux-x64";
}

function defaultDownloadSources() {
	const sources = [];
	// Internal GitLab generic package mirror — same host as the CI
	// coordinator, reachable even when the runner loses external routes.
	// CI_API_V4_URL is set by the runner for every job.
	if (env.CI_API_V4_URL) {
		sources.push(
			`${env.CI_API_V4_URL}/projects/${env.CI_PROJECT_ID ?? ""}/packages/generic/ci-bun-mirror/${PINNED_BUN_VERSION}`,
		);
	}
	sources.push("https://registry.npmmirror.com", "https://registry.npmjs.org");
	return sources;
}
function cacheDirectory() {
	if (env.RIMECUT_CI_TOOL_CACHE) return env.RIMECUT_CI_TOOL_CACHE;
	if (platform === "win32" && env.LOCALAPPDATA) {
		return join(env.LOCALAPPDATA, "rimecut-ci", "bun-bootstrap");
	}
	if (env.HOME) return join(env.HOME, ".cache", "rimecut-ci", "bun-bootstrap");
	return join(tmpdir(), "rimecut-ci-bun-bootstrap");
}

export async function ensurePinnedBun({
	fetchImpl = fetch,
	timeoutMs = 120_000,
	retryDelayMs = 2_000,
} = {}) {
	const packageName = bunPackageName();
	const target = packageName.split("/")[1];
	const binaryName = platform === "win32" ? "bun.exe" : "bun";
	const versionDirectory = join(
		cacheDirectory(),
		`bun-${PINNED_BUN_VERSION}-${target}`,
	);
	const binaryPath = join(versionDirectory, binaryName);
	if (existsSync(binaryPath)) {
		if (platform !== "win32") chmodSync(binaryPath, constants.S_IRWXU);
		return binaryPath;
	}

	mkdirSync(versionDirectory, { recursive: true });
	// An explicit registry stays authoritative (no silent fallback); otherwise
	// try each default source in order — CI runners intermittently lose the
	// route to one mirror while others still answer. The configured CI package
	// mirror is same-host as the coordinator, so it survives external
	// outages that block both public registries.
	const registries = env.RIMECUT_BUN_REGISTRY
		? [env.RIMECUT_BUN_REGISTRY]
		: defaultDownloadSources();
	let lastError = null;
	let downloaded = false;
	const archivePath = join(versionDirectory, "bun.tgz");
	outer: for (const registry of registries) {
		const url = registry.includes("/packages/generic/")
			? `${registry}/${target}-${PINNED_BUN_VERSION}.tgz`
			: `${registry}/${packageName}/-/${target}-${PINNED_BUN_VERSION}.tgz`;
		console.log(`[with-bun] downloading ${url}`);
		for (let attempt = 1; attempt <= 3; attempt += 1) {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), timeoutMs);
			const timeoutPromise = new Promise((_resolve, reject) => {
				controller.signal.addEventListener("abort", () =>
					reject(new Error("download timed out")),
				);
			});
			// Mark handled so a fetch-phase failure never surfaces this promise
			// as an unhandled rejection after its timer fires.
			timeoutPromise.catch(() => {});
			try {
				const response = await fetchImpl(url, {
					signal: controller.signal,
					...(registry.includes("/packages/generic/") && env.CI_JOB_TOKEN
						? { headers: { "JOB-TOKEN": env.CI_JOB_TOKEN } }
						: {}),
				});
				if (!response.ok) {
					throw new Error(
						`failed to download pinned bun: HTTP ${response.status ?? "no response"}`,
					);
				}
				// The watchdog covers header AND body phases: a connection that
				// stalls mid-transfer must abort and retry, not hang the job.
				const archive = await Promise.race([
					response.arrayBuffer(),
					timeoutPromise,
				]);
				writeFileSync(archivePath, Buffer.from(archive));
				downloaded = true;
				break outer;
			} catch (error) {
				lastError = error;
			} finally {
				clearTimeout(timer);
			}
			console.warn(
				`[with-bun] download attempt ${attempt} on ${registry} failed: ${lastError}`,
			);
			await new Promise((resolve) =>
				setTimeout(resolve, attempt * retryDelayMs),
			);
		}
	}
	if (!downloaded) {
		throw lastError instanceof Error ? lastError : new Error(String(lastError));
	}

	const extract = spawnSync(
		"tar",
		["-xzf", archivePath, "-C", versionDirectory],
		{
			stdio: "inherit",
		},
	);
	if (extract.status !== 0) {
		throw new Error(`failed to extract pinned bun archive: ${extract.status}`);
	}
	// npm tarball layout: package/bun(.exe)
	const nested = join(versionDirectory, "package", "bin", binaryName);
	if (existsSync(nested)) renameSync(nested, binaryPath);
	else if (!existsSync(binaryPath)) {
		throw new Error(
			`pinned bun binary missing after extraction: ${binaryPath}`,
		);
	}
	if (platform !== "win32") chmodSync(binaryPath, constants.S_IRWXU);
	return binaryPath;
}

export function shouldEnsureCoreWasmBeforeBunCommand(
	command,
	args = [],
	repoRoot = repositoryRoot,
) {
	if (command !== "bun") return false;
	let subcommand = null;
	let cwdArg = null;
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === "--") break;
		if (
			arg === "--help" ||
			arg === "-h" ||
			arg === "--version" ||
			arg === "-v"
		) {
			return false;
		}
		if (arg === "--cwd") {
			const nextArg = args[index + 1];
			if (!nextArg) return false;
			cwdArg = nextArg;
			index += 1;
			continue;
		}
		if (arg.startsWith("--cwd=")) {
			cwdArg = arg.slice("--cwd=".length);
			continue;
		}
		if (subcommand === null) {
			if (arg.startsWith("-")) {
				if (BUN_GLOBAL_VALUE_FLAGS.has(arg)) {
					index += 1;
				}
				continue;
			}
			subcommand = arg;
		}
	}
	if (subcommand !== "install" && subcommand !== "i") {
		return false;
	}
	if (!cwdArg) return true;
	const resolvedRoot = resolve(repoRoot);
	const resolvedTarget = resolve(resolvedRoot, cwdArg);
	if (resolvedTarget === resolvedRoot) return true;
	const rel = relative(resolvedRoot, resolvedTarget);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
	const topSegment = rel.split(/[\\/]/)[0];
	return topSegment === "apps" || topSegment === "packages";
}

export function ensureCoreWasmForInstall({
	repoRoot = repositoryRoot,
	pkgDir = join(repoRoot, DEFAULT_FINAL_PKG_DIR),
	buildWasmScript = join(repoRoot, "scripts", "build-wasm.mjs"),
	hasBuiltWasmImpl = hasBuiltWasmPackage,
	spawnSyncImpl = spawnSync,
	execPath = process.execPath,
	envVars = process.env,
	log = console.log,
} = {}) {
	if (hasBuiltWasmImpl(pkgDir)) {
		return { built: false, skipped: true };
	}
	log(
		`[with-bun] ${DEFAULT_FINAL_PKG_DIR} is missing; building core WASM before bun install...`,
	);
	const result = spawnSyncImpl(
		execPath,
		[buildWasmScript, "--skip-install-refresh"],
		{
			cwd: repoRoot,
			env: envVars,
			stdio: "inherit",
			shell: false,
		},
	);
	if (result.error) throw result.error;
	if (result.status !== 0) {
		throw new Error(
			`core WASM build failed with exit code ${result.status ?? 1}; first-time install requires Rust (wasm32-unknown-unknown) and wasm-pack`,
		);
	}
	return { built: true, skipped: false };
}

export async function runWithBun(
	cliArgs,
	{
		repoRoot = repositoryRoot,
		ensurePinnedBunImpl = ensurePinnedBun,
		ensureCoreWasmImpl = ensureCoreWasmForInstall,
		spawnSyncImpl = spawnSync,
		envVars = process.env,
		platformName = platform,
	} = {},
) {
	const [command, ...args] = cliArgs;
	if (!command) {
		throw new Error("Usage: node scripts/with-bun.mjs <command> [args...]");
	}
	if (shouldEnsureCoreWasmBeforeBunCommand(command, args, repoRoot)) {
		await ensureCoreWasmImpl({ repoRoot, envVars });
	}
	let executable = command;
	if (command === "bun") {
		executable = await ensurePinnedBunImpl();
	}
	const result = spawnSyncImpl(executable, args, {
		cwd: repoRoot,
		env: envVars,
		stdio: "inherit",
		// Pinned Bun resolves to a direct executable (bun/bun.exe), so
		// shell: false handles spaces in paths cleanly and avoids DEP0190.
		// Retain shell on Windows only for non-bun commands that may be .cmd shims.
		shell: command !== "bun" && platformName === "win32",
	});
	if (result.error) throw result.error;
	return result.status ?? 1;
}

async function main() {
	const cliArgs = process.argv.slice(2);
	if (cliArgs.length === 0) {
		console.error("Usage: node scripts/with-bun.mjs <command> [args...]");
		process.exit(2);
	}
	const status = await runWithBun(cliArgs);
	process.exit(status);
}

const isMain =
	resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url);

if (isMain) {
	main().catch((error) => {
		console.error(
			`[with-bun] ${error instanceof Error ? error.message : error}`,
		);
		process.exit(1);
	});
}
