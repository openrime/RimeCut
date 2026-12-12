#!/usr/bin/env node

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import process from "node:process";

function normalized(value) {
	return typeof value === "string" ? value.trim() : "";
}

export function buildMachineFingerprint(machine) {
	const guid = normalized(machine.machineGuid).toLowerCase();
	if (
		!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(guid) ||
		/^0{8}(?:-0{4}){3}-0{12}$/.test(guid)
	) {
		throw new Error(
			"a valid Windows MachineGuid is required for machine identity",
		);
	}
	return `sha256:${createHash("sha256")
		.update(`${normalized(machine.platform)}\0${guid}`)
		.digest("hex")}`;
}

function readWindowsMachineIdentity({ spawn = spawnSync } = {}) {
	if (process.platform !== "win32") {
		throw new Error("Windows Runner machine identity requires win32");
	}
	const script = [
		"$ErrorActionPreference = 'Stop'",
		"$machineGuid = (Get-ItemProperty -LiteralPath 'Registry::HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography' -Name MachineGuid).MachineGuid",
		"$gpus = @(Get-CimInstance Win32_VideoController | Sort-Object Name | Select-Object Name,DriverVersion,CurrentRefreshRate)",
		"[ordered]@{ machineGuid=$machineGuid; graphicsDrivers=$gpus } | ConvertTo-Json -Depth 4 -Compress",
	].join("; ");
	const result = spawn(
		"powershell.exe",
		[
			"-NoProfile",
			"-NonInteractive",
			"-EncodedCommand",
			Buffer.from(script, "utf16le").toString("base64"),
		],
		{
			encoding: "utf8",
			windowsHide: true,
			timeout: 10_000,
		},
	);
	if (result.status !== 0 || !result.stdout?.trim()) {
		throw new Error(
			`unable to read Windows machine identity: ${result.stderr?.trim() || "PowerShell failed"}`,
		);
	}
	try {
		return JSON.parse(result.stdout.trim());
	} catch (error) {
		throw new Error(`invalid Windows machine identity response: ${error}`);
	}
}

export function collectRunnerIdentity({
	environment = process.env,
	machine,
	designatedRunner,
} = {}) {
	const runner = normalized(environment.CI_RUNNER_ID);
	if (!runner) throw new Error("CI_RUNNER_ID is required on the designated performance runner");
	const runnerSystemId = normalized(environment.CI_RUNNER_SYSTEM_ID);
	if (!runnerSystemId)
		throw new Error("CI_RUNNER_SYSTEM_ID is required on the designated performance runner");
	if (
		designatedRunner?.platform &&
		process.platform !== designatedRunner.platform
	) {
		throw new Error(
			`designated Runner platform mismatch: expected ${designatedRunner.platform}, got ${process.platform}`,
		);
	}
	if (
		designatedRunner?.architecture &&
		normalized(environment.CI_RUNNER_EXECUTABLE_ARCH) !==
			designatedRunner.architecture
	) {
		throw new Error(
			`designated Runner architecture mismatch: expected ${designatedRunner.architecture}, got ${environment.CI_RUNNER_EXECUTABLE_ARCH ?? "missing"}`,
		);
	}
	const source = machine ?? readWindowsMachineIdentity();
	return {
		runner,
		runnerDescription: normalized(environment.CI_RUNNER_DESCRIPTION) || null,
		runnerSystemId,
		runnerArch: normalized(environment.CI_RUNNER_EXECUTABLE_ARCH) || null,
		machineFingerprint: buildMachineFingerprint({
			platform: process.platform,
			...source,
		}),
		graphicsDrivers: source.graphicsDrivers ?? [],
	};
}
