import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import test from "node:test";

import { androidCommand } from "./ci-android-dispatch.mjs";

test("dispatches Android package commands by host platform", () => {
	const [linuxCommand, linuxArgs] = androidCommand("package", "linux");
	assert.equal(linuxCommand, "bash");
	assert.equal(basename(linuxArgs.at(-1)), "ci-android-build-linux.sh");

	const [windowsCommand, windowsArgs] = androidCommand("package", "win32");
	assert.equal(windowsCommand, "powershell");
	assert.deepEqual(windowsArgs.slice(0, 4), [
		"-NoProfile",
		"-ExecutionPolicy",
		"Bypass",
		"-File",
	]);
	assert.equal(basename(windowsArgs.at(-1)), "ci-android-build-win.ps1");
});

test("dispatches packaged E2E commands by host platform", () => {
	const [linuxCommand, linuxArgs] = androidCommand("e2e", "linux");
	assert.equal(linuxCommand, "bash");
	assert.equal(basename(linuxArgs.at(-1)), "run-packaged-android-linux.sh");

	const [windowsCommand, windowsArgs] = androidCommand("e2e", "win32");
	assert.equal(windowsCommand, "powershell");
	assert.equal(basename(windowsArgs.at(-1)), "run-packaged-android-win.ps1");
});

test("Windows Android E2E hashes Node without Get-FileHash", () => {
	const [, windowsArgs] = androidCommand("e2e", "win32");
	const windowsScript = readFileSync(windowsArgs.at(-1), "utf8");

	assert.doesNotMatch(windowsScript, /\bGet-FileHash\b/);
	assert.match(windowsScript, /function Get-Sha256FileHash/);
	assert.match(
		windowsScript,
		/\[System\.Security\.Cryptography\.SHA256\]::Create\(\)/,
	);
	assert.match(windowsScript, /\[System\.BitConverter\]::ToString/);
	assert.equal(windowsScript.match(/Get-Sha256FileHash -Path/g)?.length, 2);
});

test("rejects unknown tasks and unsupported platforms", () => {
	assert.throws(
		() => androidCommand("release", "linux"),
		/unknown Android CI task/,
	);
	assert.throws(
		() => androidCommand("package", "darwin"),
		/does not support darwin/,
	);
});
