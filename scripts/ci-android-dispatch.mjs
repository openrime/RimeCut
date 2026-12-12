#!/usr/bin/env node

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { argv, exit, platform as currentPlatform } from "node:process";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const commands = {
	package: {
		linux: ["bash", [join(repoRoot, "scripts", "ci-android-build-linux.sh")]],
		win32: [
			"powershell",
			[
				"-NoProfile",
				"-ExecutionPolicy",
				"Bypass",
				"-File",
				join(repoRoot, "scripts", "ci-android-build-win.ps1"),
			],
		],
	},
	e2e: {
		linux: [
			"bash",
			[
				join(
					repoRoot,
					"tests",
					"ui_automation",
					"run-packaged-android-linux.sh",
				),
			],
		],
		win32: [
			"powershell",
			[
				"-NoProfile",
				"-ExecutionPolicy",
				"Bypass",
				"-File",
				join(
					repoRoot,
					"tests",
					"ui_automation",
					"run-packaged-android-win.ps1",
				),
			],
		],
	},
};

export function androidCommand(task, platform = currentPlatform) {
	const taskCommands = commands[task];
	if (!taskCommands) {
		throw new Error(`unknown Android CI task: ${task ?? "<missing>"}`);
	}
	const command = taskCommands[platform];
	if (!command) {
		throw new Error(`Android CI task ${task} does not support ${platform}`);
	}
	return command;
}

export async function runAndroidTask(task, platform = currentPlatform) {
	const [command, commandArgs] = androidCommand(task, platform);
	console.log(
		`android-ci: task=${task} platform=${platform} command=${command}`,
	);
	await new Promise((resolvePromise, reject) => {
		const child = spawn(command, commandArgs, {
			cwd: repoRoot,
			stdio: "inherit",
		});
		child.once("error", reject);
		child.once("exit", (code, signal) => {
			if (code === 0) {
				resolvePromise();
				return;
			}
			reject(
				new Error(
					`${task} exited with ${signal ? `signal ${signal}` : `code ${code}`}`,
				),
			);
		});
	});
}

const isMain = argv[1] && resolve(argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	runAndroidTask(argv[2]).catch((error) => {
		console.error(
			`android-ci: ${error instanceof Error ? error.message : error}`,
		);
		exit(1);
	});
}
