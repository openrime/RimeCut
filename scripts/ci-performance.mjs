#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statfsSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function roundedMilliseconds(start) {
	return Number((performance.now() - start).toFixed(3));
}

function readReport(output) {
	if (!existsSync(output)) return null;
	return JSON.parse(readFileSync(output, "utf8"));
}

function writeReport(output, report) {
	mkdirSync(dirname(output), { recursive: true });
	const temporary = `${output}.${process.pid}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`);
	renameSync(temporary, output);
}

function commandVersion(command, args = ["--version"]) {
	const result = spawnSync(command, args, {
		cwd: repositoryRoot,
		encoding: "utf8",
		timeout: 10_000,
		windowsHide: true,
	});
	if (result.error) return null;
	const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
	return output ? output.split(/\r?\n/, 1)[0] : null;
}

function filesystemSnapshot(path) {
	if (!path || !existsSync(path)) return { path: path ?? null, exists: false };
	try {
		const stats = statfsSync(path);
		return {
			path,
			exists: true,
			totalBytes: Number(stats.blocks) * Number(stats.bsize),
			freeBytes: Number(stats.bavail) * Number(stats.bsize),
		};
	} catch (error) {
		return {
			path,
			exists: true,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

function windowsSnapshot() {
	if (process.platform !== "win32") return null;
	const source = `
$ErrorActionPreference = "SilentlyContinue"
$os = Get-CimInstance Win32_OperatingSystem
$disks = @(Get-PhysicalDisk | Select-Object FriendlyName, MediaType, BusType, Size, HealthStatus)
$mpStatus = Get-MpComputerStatus
$mpPreference = Get-MpPreference
$workspace = [IO.Path]::GetFullPath($env:CI_PROJECT_DIR)
$workspaceExcluded = @($mpPreference.ExclusionPath | Where-Object {
  $candidate = [Environment]::ExpandEnvironmentVariables([string]$_)
  $workspace.StartsWith($candidate, [StringComparison]::OrdinalIgnoreCase) -or
    $candidate.StartsWith($workspace, [StringComparison]::OrdinalIgnoreCase)
}).Count -gt 0
[ordered]@{
  windows = [ordered]@{
    caption = $os.Caption
    version = $os.Version
    buildNumber = $os.BuildNumber
  }
  physicalDisks = $disks
  defender = [ordered]@{
    antivirusEnabled = $mpStatus.AntivirusEnabled
    realTimeProtectionEnabled = $mpStatus.RealTimeProtectionEnabled
    behaviorMonitorEnabled = $mpStatus.BehaviorMonitorEnabled
    ioavProtectionEnabled = $mpStatus.IoavProtectionEnabled
    exclusionPathCount = @($mpPreference.ExclusionPath).Count
    exclusionProcessCount = @($mpPreference.ExclusionProcess).Count
    workspaceExcluded = $workspaceExcluded
  }
} | ConvertTo-Json -Depth 5 -Compress
`;
	const encoded = Buffer.from(source, "utf16le").toString("base64");
	const result = spawnSync(
		"powershell.exe",
		["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
		{
			cwd: repositoryRoot,
			encoding: "utf8",
			timeout: 20_000,
			windowsHide: true,
		},
	);
	if (result.status !== 0 || !result.stdout?.trim()) {
		return {
			error: result.stderr?.trim() || `PowerShell exited with ${result.status}`,
		};
	}
	try {
		return JSON.parse(result.stdout.trim());
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

function windowsToolchainSnapshot(environment) {
	if (process.platform !== "win32") return null;
	return {
		msvcCompiler: commandVersion("cl", []),
		visualStudioVersion: environment.VisualStudioVersion ?? null,
		vcToolsVersion: environment.VCToolsVersion ?? null,
		windowsSdkVersion: environment.WindowsSDKVersion ?? null,
	};
}

export function createPerformanceReport({
	kind,
	output,
	environment = process.env,
} = {}) {
	const cpus = os.cpus();
	const snapshotTime = Date.now();
	const jobStartedTime = Date.parse(environment.CI_JOB_STARTED_AT ?? "");
	const cachePaths = [
		environment.BUN_INSTALL_CACHE_DIR,
		environment.SCCACHE_DIR,
		environment.CARGO_HOME,
		environment.RIMECUT_CI_TOOL_CACHE,
	].filter(Boolean);
	const report = {
		schemaVersion: 1,
		kind,
		startedAt: new Date().toISOString(),
		job: {
			id: environment.CI_JOB_ID ?? null,
			name: environment.CI_JOB_NAME ?? null,
			pipelineId: environment.CI_PIPELINE_ID ?? null,
			commitSha: environment.CI_COMMIT_SHA ?? null,
			runnerId: environment.CI_RUNNER_ID ?? null,
			runnerDescription: environment.CI_RUNNER_DESCRIPTION ?? null,
			runnerExecutableArch: environment.CI_RUNNER_EXECUTABLE_ARCH ?? null,
			startedAt: environment.CI_JOB_STARTED_AT ?? null,
			preScriptElapsedMs: Number.isFinite(jobStartedTime)
				? snapshotTime - jobStartedTime
				: null,
		},
		host: {
			hostname: os.hostname(),
			platform: process.platform,
			architecture: process.arch,
			release: os.release(),
			cpuModel: cpus[0]?.model ?? null,
			logicalCpuCount: cpus.length,
			totalMemoryBytes: os.totalmem(),
			freeMemoryBytes: os.freemem(),
			workspaceFilesystem: filesystemSnapshot(repositoryRoot),
			cacheFilesystems: cachePaths.map(filesystemSnapshot),
			windows: windowsSnapshot(),
		},
		tools: {
			bun: commandVersion("bun"),
			node: commandVersion("node"),
			rustc: commandVersion("rustc", ["--version"]),
			cargo: commandVersion("cargo", ["--version"]),
			git: commandVersion("git", ["--version"]),
			gitLfs: commandVersion("git", ["lfs", "version"]),
			sccache: environment.RUSTC_WRAPPER
				? commandVersion(environment.RUSTC_WRAPPER, ["--version"])
				: commandVersion("sccache", ["--version"]),
			windowsToolchain: windowsToolchainSnapshot(environment),
		},
		cache: {
			sccache: null,
		},
		phases: [],
	};
	console.log(
		`ci-performance: snapshot kind=${kind} runner=${report.job.runnerId ?? "unknown"} platform=${report.host.platform} preScriptMs=${report.job.preScriptElapsedMs ?? "unknown"}`,
	);
	writeReport(output, report);
	return report;
}

export function appendSccacheStats({ output, stats, error = null }) {
	const report = readReport(output);
	if (!report) throw new Error(`performance report does not exist: ${output}`);
	const values = stats?.stats;
	report.cache ??= {};
	report.cache.sccache = values
		? {
				version: stats.version ?? null,
				cacheSizeBytes: stats.cache_size ?? null,
				maxCacheSizeBytes: stats.max_cache_size ?? null,
				compileRequests: values.compile_requests ?? null,
				requestsExecuted: values.requests_executed ?? null,
				requestsNotCacheable: values.requests_not_cacheable ?? null,
				cacheHits: values.cache_hits?.counts ?? {},
				cacheMisses: values.cache_misses?.counts ?? {},
				cacheErrors: values.cache_errors?.counts ?? {},
				cacheReadErrors: values.cache_read_errors ?? null,
				cacheWriteErrors: values.cache_write_errors ?? null,
				compileFailures: values.compile_fails ?? null,
				error: null,
			}
		: { error: error ?? "sccache statistics were unavailable" };
	report.updatedAt = new Date().toISOString();
	writeReport(output, report);
}

export function collectSccacheStats({ output, executable }) {
	const result = spawnSync(
		executable,
		["--show-stats", "--stats-format", "json"],
		{
			cwd: repositoryRoot,
			encoding: "utf8",
			timeout: 10_000,
			windowsHide: true,
		},
	);
	if (result.status !== 0 || !result.stdout?.trim()) {
		appendSccacheStats({
			output,
			error:
				result.stderr?.trim() ||
				result.error?.message ||
				`sccache exited with ${result.status}`,
		});
		return;
	}
	try {
		appendSccacheStats({ output, stats: JSON.parse(result.stdout) });
	} catch (error) {
		appendSccacheStats({
			output,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

export async function recordPerformancePhase({
	output,
	phase,
	command = null,
	run,
}) {
	const startedAt = new Date().toISOString();
	const start = performance.now();
	let status = "success";
	let errorMessage = null;
	try {
		return await run();
	} catch (error) {
		status = "failed";
		errorMessage = error instanceof Error ? error.message : String(error);
		throw error;
	} finally {
		const report = readReport(output);
		if (report) {
			report.phases.push({
				phase,
				status,
				startedAt,
				durationMs: roundedMilliseconds(start),
				command,
				error: errorMessage,
			});
			report.updatedAt = new Date().toISOString();
			writeReport(output, report);
			console.log(
				`ci-performance: phase=${phase} status=${status} durationMs=${report.phases.at(-1).durationMs}`,
			);
		}
	}
}

export function appendPerformancePhase({
	output,
	phase,
	status,
	durationMs,
	command = null,
	error = null,
}) {
	const report = readReport(output);
	if (!report) throw new Error(`performance report does not exist: ${output}`);
	const numericDuration = Number(durationMs);
	if (!Number.isFinite(numericDuration) || numericDuration < 0) {
		throw new Error(`invalid phase duration: ${durationMs}`);
	}
	report.phases.push({
		phase,
		status,
		startedAt: null,
		durationMs: Number(numericDuration.toFixed(3)),
		command,
		error,
	});
	report.updatedAt = new Date().toISOString();
	writeReport(output, report);
	console.log(
		`ci-performance: phase=${phase} status=${status} durationMs=${report.phases.at(-1).durationMs}`,
	);
}

export async function runMeasuredCommand({ output, phase, command, args }) {
	return recordPerformancePhase({
		output,
		phase,
		command: [command, ...args],
		run: () =>
			new Promise((resolvePromise, reject) => {
				const child = spawn(command, args, {
					cwd: repositoryRoot,
					env: process.env,
					stdio: "inherit",
					windowsHide: true,
				});
				child.once("error", reject);
				child.once("exit", (code, signal) => {
					if (code === 0) resolvePromise();
					else
						reject(
							new Error(
								`${command} exited with ${signal ? `signal ${signal}` : `code ${code}`}`,
							),
						);
				});
			}),
	});
}

function option(name) {
	const index = process.argv.indexOf(name);
	return index >= 0 ? process.argv[index + 1] : null;
}

async function main() {
	const action = process.argv[2];
	const output = resolve(
		option("--output") ?? "ci-results/performance/job.json",
	);
	if (action === "snapshot") {
		createPerformanceReport({ kind: option("--kind") ?? "ci-job", output });
		return;
	}
	if (action === "run") {
		const separator = process.argv.indexOf("--");
		if (separator < 0 || separator === process.argv.length - 1) {
			throw new Error("run requires a command after --");
		}
		const [command, ...args] = process.argv.slice(separator + 1);
		await runMeasuredCommand({
			output,
			phase: option("--phase") ?? command,
			command,
			args,
		});
		return;
	}
	if (action === "record") {
		appendPerformancePhase({
			output,
			phase: option("--phase") ?? "measured-command",
			status: option("--status") ?? "success",
			durationMs: option("--duration-ms"),
		});
		return;
	}
	if (action === "sccache-stats") {
		const executable = option("--sccache");
		if (!executable) throw new Error("sccache-stats requires --sccache");
		collectSccacheStats({ output, executable });
		return;
	}
	throw new Error(
		"Usage: ci-performance.mjs <snapshot|run|record|sccache-stats> --output <path> [--kind/--phase/status/duration-ms/sccache <value>] [-- command ...]",
	);
}

const isMain =
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	main().catch((error) => {
		console.error(
			`ci-performance: ${error instanceof Error ? error.message : error}`,
		);
		process.exitCode = 1;
	});
}
