#!/usr/bin/env bun

import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function pluginBuildSteps(_platform = process.platform) {
	return [
		["bun", ["install", "--frozen-lockfile"]],
		["bun", ["run", "--cwd", "packages/api", "build"]],
		["bun", ["run", "--cwd", "packages/plugin-gyro-stabilizer", "build"]],
		["bun", ["run", "--cwd", "packages/plugin-panorama", "build"]],
		["bun", ["run", "--cwd", "packages/tracking-contract", "build"]],
		["bun", ["run", "--cwd", "packages/inference-contract", "build"]],
		["bun", ["run", "--cwd", "packages/plugin-tracking", "build"]],
		["bun", ["run", "--cwd", "packages/provider-tracking-yolov8n", "build"]],
		["bun", ["scripts/ci-build-artifacts.mjs", "write", "public-plugins"]],
	];
}

function runStep([command, args]) {
	// Route bun steps through the pinned bootstrap (scripts/with-bun.mjs)
	// so child installs do not regress to the host Bun version.
	const isBun = command === "bun";
	const result = spawnSync(
		isBun ? process.execPath : command,
		isBun ? ["scripts/with-bun.mjs", "bun", ...args] : args,
		{
			cwd: repositoryRoot,
			env: process.env,
			stdio: "inherit",
			shell: process.platform === "win32",
		},
	);
	if (result.error) throw result.error;
	if (result.status !== 0) {
		throw new Error(`${command} exited with code ${result.status ?? 1}`);
	}
}

export function main(platform = process.platform) {
	for (const step of pluginBuildSteps(platform)) runStep(step);
}

if (import.meta.main) main();
