#!/usr/bin/env node

import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, posix as posixPath, resolve } from "node:path";
import {
	arch,
	argv,
	env,
	exit,
	platform as currentPlatform,
} from "node:process";
import { fileURLToPath } from "node:url";
import { fetchCargoDependencies } from "./ci-cargo-fetch.mjs";

import {
	createPerformanceReport,
	recordPerformancePhase,
} from "./ci-performance.mjs";

const linuxCacheRoot = "/cache/rimecut/linux-amd64/ci-base-2026.08.5";
const defaultNativeCacheVersion = "2026.08.1";
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const taskSteps = {
	"build-plugins": [["bun", ["scripts/ci-build-plugins.mjs"]]],
	"release-evidence": [
		[
			"bun",
			[
				"scripts/generate-release-evidence.mjs",
				"generate",
				"--root",
				".",
				"--output",
				"release-evidence",
				"--commit",
				env.CI_COMMIT_SHA ?? "",
				"--pipeline",
				env.CI_PIPELINE_ID ?? "",
				"--model-source",
				"scripts/prepare-model.mjs",
			],
		],
	],
	lint: [
		["bun", ["install", "--frozen-lockfile"]],
		["bun", ["run", "lint"]],
		["bun", ["run", "check:codec-protocol"]],
	],
	typecheck: [
		["bun", ["install", "--frozen-lockfile"]],
		["bun", ["run", "--cwd", "packages/api", "build"]],
		["bun", ["run", "typecheck"]],
	],
	"test-ts": [
		["bun", ["install", "--frozen-lockfile"]],
		["bun", ["install", "--cwd", "packages/api", "--frozen-lockfile"]],
		["bun", ["run", "--cwd", "packages/api", "build"]],
		["bun", ["scripts/check-adaptive_pano-production-boundary.mjs"]],
		[
			"bun",
			["test", "scripts/check-adaptive_pano-production-boundary.test.mjs"],
		],
		["bun", ["run", "test:contracts"]],
		["bun", ["test", "apps/", "packages/"]],
	],
	"test-rust": [["bun", ["scripts/run-rust-logic-tests.mjs"]]],
};

export function portableTaskSteps(task) {
	const steps = taskSteps[task];
	if (!steps) {
		throw new Error(`unknown portable CI task: ${task ?? "<missing>"}`);
	}
	return steps.map(([command, args]) => [command, [...args]]);
}

export function portableEnvironment({
	platform = currentPlatform,
	hostArch = arch,
	baseEnv = env,
} = {}) {
	const nextEnv = { ...baseEnv };
	if (platform === "linux" && hostArch === "x64") {
		nextEnv.BUN_INSTALL_CACHE_DIR = posixPath.join(linuxCacheRoot, "bun");
		nextEnv.CARGO_HOME = posixPath.join(linuxCacheRoot, "cargo");
		nextEnv.CARGO_NET_GIT_FETCH_WITH_CLI = "true";
		nextEnv.RUSTC_WRAPPER = "/usr/local/bin/sccache";
		nextEnv.CARGO_BUILD_RUSTC_WRAPPER = "/usr/local/bin/sccache";
		nextEnv.SCCACHE_DIR = posixPath.join(linuxCacheRoot, "sccache");
		nextEnv.SCCACHE_CACHE_SIZE = "30G";
		// with-bun bootstrap cache lives on the same host-mounted /cache volume
		// so the pinned bun binary survives across Docker jobs on one runner.
		nextEnv.RIMECUT_CI_TOOL_CACHE = posixPath.join(linuxCacheRoot, "tools");
		return nextEnv;
	}

	if (platform === "darwin" && hostArch === "arm64") {
		const cacheRoot = join(
			baseEnv.HOME ?? homedir(),
			"Library",
			"Caches",
			"rimecut-ci",
			"darwin-arm64",
			baseEnv.RIMECUT_NATIVE_CACHE_VERSION ?? defaultNativeCacheVersion,
		);
		nextEnv.BUN_INSTALL_CACHE_DIR = join(cacheRoot, "bun");
		nextEnv.RIMECUT_MODEL_CACHE = join(cacheRoot, "models");
		nextEnv.RIMECUT_CI_TOOL_CACHE = join(cacheRoot, "tools");
		return nextEnv;
	}

	if (platform === "win32" && hostArch === "x64") {
		const localAppData = baseEnv.LOCALAPPDATA;
		if (!localAppData) {
			throw new Error("LOCALAPPDATA is required on a Windows CI host");
		}
		const cacheRoot = join(
			localAppData,
			"rimecut-ci",
			"windows-amd64",
			baseEnv.RIMECUT_NATIVE_CACHE_VERSION ?? defaultNativeCacheVersion,
		);
		nextEnv.BUN_INSTALL_CACHE_DIR = join(cacheRoot, "bun");
		nextEnv.RIMECUT_MODEL_CACHE = join(cacheRoot, "models");
		nextEnv.RIMECUT_CI_TOOL_CACHE = join(cacheRoot, "tools");
		return nextEnv;
	}

	throw new Error(`unsupported portable CI host: ${platform}-${hostArch}`);
}

async function runStep(command, commandArgs, taskEnv) {
	// bun.lock is generated with a pinned Bun (see scripts/with-bun.mjs);
	// route every "bun" step through the pinned binary so CI hosts whose
	// image carries a newer Bun still pass --frozen-lockfile.
	if (command === "bun") {
		await runStep(
			process.execPath,
			["scripts/with-bun.mjs", "bun", ...commandArgs],
			taskEnv,
		);
		return;
	}
	console.log(
		`portable-ci: command=${command} args=${JSON.stringify(commandArgs)}`,
	);
	await new Promise((resolvePromise, reject) => {
		const child = spawn(command, commandArgs, {
			cwd: repoRoot,
			env: taskEnv,
			stdio: "inherit",
			shell: currentPlatform === "win32",
		});
		child.once("error", reject);
		child.once("exit", (code, signal) => {
			if (code === 0) {
				resolvePromise();
				return;
			}
			reject(
				new Error(
					`${command} exited with ${signal ? `signal ${signal}` : `code ${code}`}`,
				),
			);
		});
	});
}

async function writeReport(task, status, errorMessage) {
	const outputDirectory = join(repoRoot, "ci-results", "portable");
	await mkdir(outputDirectory, { recursive: true });
	const report = {
		task,
		status,
		platform: currentPlatform,
		architecture: arch,
		runnerId: env.CI_RUNNER_ID ?? null,
		runnerDescription: env.CI_RUNNER_DESCRIPTION ?? null,
		runnerExecutableArch: env.CI_RUNNER_EXECUTABLE_ARCH ?? null,
		jobId: env.CI_JOB_ID ?? null,
		commitSha: env.CI_COMMIT_SHA ?? null,
		error: errorMessage ?? null,
	};
	await writeFile(
		join(outputDirectory, `${task}.json`),
		`${JSON.stringify(report, null, 2)}\n`,
	);
}

export function portableStepPhase(task, index, command, commandArgs) {
	const detail = commandArgs
		.filter((argument) => !argument.startsWith("--"))
		.slice(0, 2)
		.join("-")
		.replace(/[^a-zA-Z0-9]+/g, "-")
		.replace(/^-|-$/g, "");
	return `${task}-${index + 1}-${command}${detail ? `-${detail}` : ""}`;
}

export async function runPortableTask(task) {
	const taskEnv = portableEnvironment();
	const performanceOutput = join(
		repoRoot,
		"ci-results",
		"performance",
		`portable-${task}.json`,
	);
	createPerformanceReport({
		kind: `portable-${task}`,
		output: performanceOutput,
		environment: taskEnv,
	});
	console.log(
		`portable-ci: task=${task} platform=${currentPlatform} arch=${arch}`,
	);
	try {
		if (task === "test-rust" && currentPlatform === "darwin") {
			fetchCargoDependencies({ root: repoRoot, env: taskEnv });
			taskEnv.CARGO_NET_GIT_FETCH_WITH_CLI = "true";
		}
		const steps = portableTaskSteps(task);
		for (const [index, [command, commandArgs]] of steps.entries()) {
			await recordPerformancePhase({
				output: performanceOutput,
				phase: portableStepPhase(task, index, command, commandArgs),
				command: [command, ...commandArgs],
				run: () => runStep(command, commandArgs, taskEnv),
			});
		}
		await writeReport(task, "success");
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		await writeReport(task, "failed", message);
		throw error;
	}
}

const isMain = argv[1] && resolve(argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const task = argv[2] ?? env.RIMECUT_PORTABLE_TASK;
	runPortableTask(task).catch((error) => {
		console.error(
			`portable-ci: ${error instanceof Error ? error.message : error}`,
		);
		exit(1);
	});
}
