#!/usr/bin/env bun

import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const TEST_ARGUMENTS = ["test", "-p", "time", "-p", "bridge", "--verbose"];
const SCRIPT_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const CANDIDATE_VSDEVCMD = [
	"C:\\Program Files\\Microsoft Visual Studio\\2022\\Community\\Common7\\Tools\\VsDevCmd.bat",
	"C:\\Program Files\\Microsoft Visual Studio\\2022\\Professional\\Common7\\Tools\\VsDevCmd.bat",
	"C:\\Program Files\\Microsoft Visual Studio\\2022\\Enterprise\\Common7\\Tools\\VsDevCmd.bat",
	"C:\\Program Files\\Microsoft Visual Studio\\2022\\BuildTools\\Common7\\Tools\\VsDevCmd.bat",
	"C:\\Program Files (x86)\\Microsoft Visual Studio\\2022\\BuildTools\\Common7\\Tools\\VsDevCmd.bat",
];
const DEFAULT_VSDEVCMD =
	CANDIDATE_VSDEVCMD.find((candidate) => existsSync(candidate)) ??
	CANDIDATE_VSDEVCMD[CANDIDATE_VSDEVCMD.length - 1];

export function rustTestInvocation({
	platform = process.platform,
	env = process.env,
} = {}) {
	if (platform === "linux") {
		return {
			command: "bash",
			args: [
				join(SCRIPT_DIRECTORY, "run-rust-logic-tests-linux.sh"),
				...TEST_ARGUMENTS,
			],
		};
	}

	if (platform !== "win32") {
		return { command: "cargo", args: TEST_ARGUMENTS };
	}

	const developerCommand = env.RIMECUT_VSDEVCMD ?? DEFAULT_VSDEVCMD;
	return {
		command: env.ComSpec ?? "cmd.exe",
		args: [
			"/d",
			"/s",
			"/c",
			`call "${developerCommand}" -no_logo && cargo ${TEST_ARGUMENTS.join(" ")}`,
		],
		developerCommand,
		windowsVerbatimArguments: true,
	};
}

export function main() {
	const invocation = rustTestInvocation();
	if (invocation.developerCommand && !existsSync(invocation.developerCommand)) {
		throw new Error(
			`Visual Studio developer command not found: ${invocation.developerCommand}`,
		);
	}
	const result = spawnSync(invocation.command, invocation.args, {
		stdio: "inherit",
		env: process.env,
		windowsVerbatimArguments: invocation.windowsVerbatimArguments,
	});
	if (result.error) throw result.error;
	if (result.status !== 0) process.exit(result.status ?? 1);
}

if (import.meta.main) main();
