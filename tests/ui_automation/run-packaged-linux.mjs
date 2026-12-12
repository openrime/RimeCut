#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import {
	accessSync,
	chmodSync,
	closeSync,
	constants,
	copyFileSync,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SCRIPT_PATH), "../..");
const DEFAULT_RESULTS = join(REPO_ROOT, "e2e-results/linux");
const ARTIFACT_SCRIPT = join(REPO_ROOT, "scripts/ci-artifacts.mjs");
const FIXTURE_SOURCE = join(REPO_ROOT, "tests/ui_automation/fixtures");
const STATES = [
	"INIT",
	"ARTIFACT_VERIFIED",
	"ROOT_CREATED",
	"IMAGE_PREFLIGHT_PASSED",
	"FIXTURES_VERIFIED",
	"APPIMAGE_EXTRACTED",
	"DISPLAY_READY",
	"DBUS_READY",
	"NORMAL_START_PROVED",
	"NORMAL_STOPPED",
	"E2E_APP_STARTED",
	"WEBDRIVER_READY",
	"WDIO_FINISHED",
	"DIAGNOSTICS_CAPTURED",
	"CLEANUP_FINISHED",
];
const FIXTURES = new Map([
	[
		"test-video.mp4",
		"750113188a2a8d35f2584faeaba8167b576270a0c3bfdd6e664d5cb1b4656f76",
	],
	[
		"test-panoramic.mp4",
		"8e6aff569d69d35b231a852e4359fc465d73ed2df64bcac6e465d390fe9cc557",
	],
	[
		"test-color.mp4",
		"50722877b7da38caf8bbca2cc9381a57c10736d58fbbc34b9c0f4d3532cc76d8",
	],
]);
const RUNTIME_COMMANDS = [
	"bun",
	"curl",
	"dbus-daemon",
	"ffprobe",
	"file",
	"glxinfo",
	"gst-inspect-1.0",
	"gst-launch-1.0",
	"ldd",
	"mcookie",
	"ps",
	"rimecut-linux-desktop-doctor",
	"setsid",
	"sha256sum",
	"ss",
	"unzip",
	"xauth",
	"xdpyinfo",
	"xwd",
	"Xvfb",
];
const TIMEOUTS = {
	artifact: 60_000,
	preflight: 120_000,
	extract: 120_000,
	display: 30_000,
	dbus: 30_000,
	normalStart: 15_000,
	webdriver: 180_000,
	wdio: 600_000,
	gracefulStop: 15_000,
	forcedStop: 10_000,
};

export class RunnerError extends Error {
	constructor(message, classification, category, details = {}) {
		super(message);
		this.name = "RunnerError";
		this.classification = classification;
		this.category = category;
		this.details = details;
	}
}

function required(value, name) {
	if (!value)
		throw new RunnerError(
			`${name} is required`,
			"delivery/contract",
			"input-validation",
		);
	return value;
}

function positiveInteger(value, name) {
	if (!/^\d+$/.test(String(value ?? "")) || Number(value) < 1) {
		throw new RunnerError(
			`${name} must be a positive integer`,
			"delivery/contract",
			"input-validation",
		);
	}
	return String(value);
}

function option(args, name, fallback) {
	const index = args.indexOf(name);
	if (index === -1) return fallback;
	const value = args[index + 1];
	if (!value || value.startsWith("--")) {
		throw new RunnerError(
			`${name} requires a value`,
			"test/harness",
			"argument-parsing",
		);
	}
	return value;
}

export function parseOptions(argv, env = process.env) {
	const args = [...argv];
	const command = args[0] && !args[0].startsWith("--") ? args.shift() : "run";
	const results = resolve(
		option(args, "--results", env.RIMECUT_E2E_RESULTS || DEFAULT_RESULTS),
	);
	if (command === "cleanup") return { command, results };
	if (command !== "run") {
		throw new RunnerError(
			`unknown command: ${command}`,
			"test/harness",
			"argument-parsing",
		);
	}
	const commit = required(
		option(args, "--commit", env.CI_COMMIT_SHA),
		"--commit/CI_COMMIT_SHA",
	);
	if (!/^[0-9a-f]{40}$/i.test(commit)) {
		throw new RunnerError(
			"commit must be a 40-character SHA",
			"delivery/contract",
			"input-validation",
		);
	}
	return {
		command,
		results,
		artifactInput: resolve(
			required(
				option(
					args,
					"--artifact",
					env.RIMECUT_ARTIFACT_INPUT || env.RIMECUT_ARTIFACT_DIR,
				),
				"--artifact/RIMECUT_ARTIFACT_INPUT",
			),
		),
		project: required(
			option(args, "--project", env.CI_PROJECT_PATH),
			"--project/CI_PROJECT_PATH",
		),
		commit,
		pipeline: positiveInteger(
			option(args, "--pipeline", env.CI_PIPELINE_ID),
			"--pipeline/CI_PIPELINE_ID",
		),
		producerJob: positiveInteger(
			option(args, "--producer-job", env.RIMECUT_LINUX_PACKAGE_JOB_ID),
			"--producer-job/RIMECUT_LINUX_PACKAGE_JOB_ID",
		),
		jobId: positiveInteger(
			option(args, "--job", env.CI_JOB_ID || process.pid),
			"--job/CI_JOB_ID",
		),
		version: required(
			option(args, "--version", env.RIMECUT_APP_VERSION),
			"--version/RIMECUT_APP_VERSION",
		).replace(/^v/, ""),
	};
}

export function artifactVerifierArgs(mode, options, directory) {
	const args = [
		ARTIFACT_SCRIPT,
		mode,
		"--directory",
		directory,
		"--project",
		options.project,
		"--commit",
		options.commit,
		"--pipeline",
		options.pipeline,
		"--job",
		options.producerJob,
		"--platform",
		"linux",
		"--version",
		options.version,
	];
	if (mode === "path") args.push("--role", "appimage");
	return args;
}

function atomicJson(path, value) {
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.tmp-${process.pid}`;
	writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
		mode: 0o600,
	});
	try {
		renameSync(temporary, path);
	} finally {
		if (existsSync(temporary)) rmSync(temporary, { force: true });
	}
}

function appendJson(path, value) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value)}\n`, { flag: "a", mode: 0o600 });
}

function prepareResults(results) {
	if (!isAbsolute(results) || results === sep) {
		throw new RunnerError(
			"results path must be absolute and non-root",
			"test/harness",
			"results-validation",
		);
	}
	if (existsSync(results) && readdirSync(results).length > 0) {
		throw new RunnerError(
			`results directory must be empty: ${results}`,
			"test/harness",
			"results-validation",
		);
	}
	for (const child of [
		"artifact",
		"preflight",
		"default-startup",
		"runtime",
		"junit",
		"screenshots-and-page-state",
		"cleanup",
	])
		mkdirSync(join(results, child), { recursive: true });
}

function statePaths(results) {
	return {
		state: join(results, "runtime/state.json"),
		history: join(results, "runtime/state-history.jsonl"),
		failure: join(results, "first-failure.json"),
		ownership: join(results, "runtime/ownership.json"),
		cleanup: join(results, "cleanup-status.json"),
	};
}

function currentState(results) {
	const path = statePaths(results).state;
	if (!existsSync(path)) return "INIT";
	return JSON.parse(readFileSync(path, "utf8")).state;
}

function transition(results, state, details = {}) {
	if (!STATES.includes(state))
		throw new Error(`invalid runtime state: ${state}`);
	const previous = currentState(results);
	if (STATES.indexOf(state) < STATES.indexOf(previous)) {
		throw new Error(`non-monotonic state transition: ${previous} -> ${state}`);
	}
	const record = {
		state,
		previous,
		timestamp: new Date().toISOString(),
		...details,
	};
	atomicJson(statePaths(results).state, record);
	appendJson(statePaths(results).history, record);
}

export function recordFirstFailure(
	results,
	error,
	state = currentState(results),
) {
	const path = statePaths(results).failure;
	if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
	const ownershipFile = statePaths(results).ownership;
	const ownedProcesses = existsSync(ownershipFile)
		? JSON.parse(readFileSync(ownershipFile, "utf8")).processes || {}
		: {};
	const record = {
		timestamp: new Date().toISOString(),
		state,
		classification: error.classification || "test/harness",
		commandCategory: error.category || "runner",
		message: error.message || String(error),
		details: error.details || {},
		ownedProcesses,
		logs: {
			applicationStdout: "runtime/application.stdout.log",
			applicationStderr: "runtime/application.stderr.log",
			xvfb: "runtime/xvfb.log",
			dbus: "runtime/dbus.log",
			webdriver: "runtime/webdriver-wait.log",
			wdio: "runtime/wdio.log",
		},
	};
	try {
		const fd = openSync(
			path,
			constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
			0o600,
		);
		try {
			writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`);
		} finally {
			closeSync(fd);
		}
	} catch (writeError) {
		if (!existsSync(path)) throw writeError;
	}
	return record;
}

function xmlEscape(value) {
	return String(value)
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
}

export function ensureFailureDiagnostics(results, failure) {
	const state = failure.state || "INIT";
	const message = failure.message || "Linux packaged E2E failed";
	const junitPath = join(results, "junit/runner-failure.xml");
	if (!existsSync(junitPath)) {
		writeFileSync(
			junitPath,
			`<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="linux-packaged-e2e-runner" tests="1" failures="1"><testcase classname="linux-packaged-e2e" name="${xmlEscape(state)}"><failure type="${xmlEscape(failure.classification)}" message="${xmlEscape(message)}">${xmlEscape(JSON.stringify(failure.details || {}))}</failure></testcase></testsuite>\n`,
		);
	}
	const pagePath = join(
		results,
		"screenshots-and-page-state/page-state-unavailable.json",
	);
	if (!existsSync(pagePath)) {
		atomicJson(pagePath, {
			available: false,
			state,
			reason: message,
			classification: failure.classification,
		});
	}
	for (const path of [
		"default-startup/application.stdout.log",
		"default-startup/application.stderr.log",
		"runtime/application.stdout.log",
		"runtime/application.stderr.log",
		"runtime/xvfb.log",
		"runtime/dbus.log",
		"runtime/webdriver-wait.log",
		"runtime/wdio.log",
		"runtime/wdio.stderr.log",
	]) {
		const absolute = join(results, path);
		if (!existsSync(absolute))
			writeFileSync(absolute, `not started; first failure at ${state}\n`);
	}
}

function commandPath(command) {
	const result = spawnSync(
		"bash",
		["-lc", `command -v -- ${JSON.stringify(command)}`],
		{ encoding: "utf8" },
	);
	return result.status === 0 ? result.stdout.trim() : "";
}

export function missingRuntimeCommands(resolveCommand = commandPath) {
	return RUNTIME_COMMANDS.filter((command) => !resolveCommand(command));
}

function writeInventory(results, options) {
	const allowed = {
		CI_PROJECT_PATH: options.project,
		CI_COMMIT_SHA: options.commit,
		CI_PIPELINE_ID: options.pipeline,
		CI_JOB_ID: options.jobId,
		RIMECUT_LINUX_PACKAGE_JOB_ID: options.producerJob,
		RIMECUT_APP_VERSION: options.version,
		RIMECUT_E2E_RESULTS: results,
		CI_JOB_IMAGE: process.env.CI_JOB_IMAGE || null,
	};
	atomicJson(join(results, "preflight/environment.json"), allowed);
	const commands = [
		"uname -a",
		"cat /etc/os-release",
		"bun --version",
		"node --version",
		"gst-inspect-1.0 --version",
	];
	const output = commands
		.map((command) => {
			const result = spawnSync("bash", ["-lc", command], { encoding: "utf8" });
			return `$ ${command}\n${result.stdout}${result.stderr}`;
		})
		.join("\n");
	writeFileSync(join(results, "preflight/runtime-inventory.log"), output);
}

export function validateArchiveEntryNames(entries) {
	if (!entries.length)
		throw new RunnerError(
			"artifact archive is empty",
			"delivery/contract",
			"archive-inspection",
		);
	for (const entry of entries) {
		const components = entry.split("/");
		if (
			entry.startsWith("/") ||
			components.includes("..") ||
			(components.includes("") && !entry.endsWith("/"))
		) {
			throw new RunnerError(
				`unsafe artifact archive entry: ${entry}`,
				"delivery/contract",
				"archive-inspection",
			);
		}
	}
	const nestedDelivery = entries.some((entry) =>
		entry.startsWith("ci-delivery/linux/"),
	);
	const outsideDelivery = nestedDelivery
		? entries.some((entry) => !entry.startsWith("ci-delivery/linux/"))
		: entries.some((entry) => entry.replace(/\/$/, "").includes("/"));
	if (outsideDelivery) {
		throw new RunnerError(
			"artifact archive contains entries outside one Linux delivery directory",
			"delivery/contract",
			"archive-inspection",
		);
	}
	return entries;
}

export function validateArchiveEntryTypes(entries) {
	validateArchiveEntryNames(entries.map((entry) => entry.name));
	for (const entry of entries) {
		const directory = entry.type === "directory" && entry.name.endsWith("/");
		const file = entry.type === "file" && !entry.name.endsWith("/");
		if (!directory && !file) {
			throw new RunnerError(
				`unsafe artifact archive entry type: ${entry.name} (${entry.type})`,
				"delivery/contract",
				"archive-inspection",
			);
		}
	}
	return entries;
}

function readArchiveBytes(fd, length, position) {
	const buffer = Buffer.alloc(length);
	if (readSync(fd, buffer, 0, length, position) !== length)
		throw new Error("short archive read");
	return buffer;
}

function decodeArchiveName(buffer) {
	const name = buffer.toString("utf8");
	if (
		Buffer.from(name, "utf8").compare(buffer) !== 0 ||
		[...name].some((character) => {
			const code = character.charCodeAt(0);
			return code < 0x20 || code === 0x7f;
		})
	)
		throw new Error("archive entry name is not canonical UTF-8 text");
	return name;
}

function unixArchiveType(mode) {
	switch (mode & 0o170000) {
		case 0o010000:
			return "fifo";
		case 0o020000:
			return "character-device";
		case 0o040000:
			return "directory";
		case 0o060000:
			return "block-device";
		case 0o100000:
			return "file";
		case 0o120000:
			return "symlink";
		case 0o140000:
			return "socket";
		default:
			return "special";
	}
}

function validateZipExtraFields(buffer) {
	let offset = 0;
	while (offset < buffer.length) {
		if (offset + 4 > buffer.length)
			throw new Error("ZIP extra field header is truncated");
		const id = buffer.readUInt16LE(offset);
		const length = buffer.readUInt16LE(offset + 2);
		offset += 4;
		if (offset + length > buffer.length)
			throw new Error("ZIP extra field payload is truncated");
		// The accepted producer emits only timestamps and numeric Unix UID/GID.
		// Link/device-capable Unix extras and ZIP64 are rejected before extraction.
		if (id !== 0x5455 && id !== 0x7875)
			throw new Error(`unsupported ZIP extra field: 0x${id.toString(16)}`);
		offset += length;
	}
}

export function inspectZipEntries(archive) {
	const fd = openSync(archive, "r");
	try {
		const size = fstatSync(fd).size;
		const tailLength = Math.min(size, 65_557);
		const tailStart = size - tailLength;
		const tail = readArchiveBytes(fd, tailLength, tailStart);
		let eocd = -1;
		for (let offset = tail.length - 22; offset >= 0; offset -= 1) {
			if (tail.readUInt32LE(offset) === 0x06054b50) {
				eocd = offset;
				break;
			}
		}
		if (eocd < 0) throw new Error("ZIP end-of-central-directory is missing");
		const commentLength = tail.readUInt16LE(eocd + 20);
		if (tailStart + eocd + 22 + commentLength !== size)
			throw new Error("ZIP end-of-central-directory length is inconsistent");
		const disk = tail.readUInt16LE(eocd + 4);
		const centralDisk = tail.readUInt16LE(eocd + 6);
		const diskEntries = tail.readUInt16LE(eocd + 8);
		const entryCount = tail.readUInt16LE(eocd + 10);
		const centralSize = tail.readUInt32LE(eocd + 12);
		const centralOffset = tail.readUInt32LE(eocd + 16);
		if (
			disk !== 0 ||
			centralDisk !== 0 ||
			diskEntries !== entryCount ||
			entryCount > 1_024 ||
			centralSize > 16 * 1024 * 1024 ||
			centralOffset === 0xffffffff ||
			centralSize === 0xffffffff ||
			centralOffset + centralSize !== tailStart + eocd
		)
			throw new Error(
				"multi-disk, ZIP64, or oversized archives are unsupported",
			);
		const central = readArchiveBytes(fd, centralSize, centralOffset);
		const entries = [];
		const names = new Set();
		let offset = 0;
		for (let index = 0; index < entryCount; index += 1) {
			if (
				offset + 46 > central.length ||
				central.readUInt32LE(offset) !== 0x02014b50
			)
				throw new Error("ZIP central-directory entry is malformed");
			const versionMadeBy = central.readUInt16LE(offset + 4);
			const flags = central.readUInt16LE(offset + 8);
			const nameLength = central.readUInt16LE(offset + 28);
			const extraLength = central.readUInt16LE(offset + 30);
			const entryCommentLength = central.readUInt16LE(offset + 32);
			const startDisk = central.readUInt16LE(offset + 34);
			const externalAttributes = central.readUInt32LE(offset + 38);
			const localOffset = central.readUInt32LE(offset + 42);
			const next = offset + 46 + nameLength + extraLength + entryCommentLength;
			if (
				next > central.length ||
				(flags & 0x0001) !== 0 ||
				startDisk !== 0 ||
				localOffset === 0xffffffff ||
				localOffset + 30 > centralOffset
			)
				throw new Error("ZIP entry uses unsupported or inconsistent metadata");
			const name = decodeArchiveName(
				central.subarray(offset + 46, offset + 46 + nameLength),
			);
			validateZipExtraFields(
				central.subarray(
					offset + 46 + nameLength,
					offset + 46 + nameLength + extraLength,
				),
			);
			if (names.has(name)) throw new Error(`duplicate ZIP entry: ${name}`);
			names.add(name);
			const local = readArchiveBytes(fd, 30, localOffset);
			if (local.readUInt32LE(0) !== 0x04034b50)
				throw new Error("ZIP local entry header is malformed");
			if (local.readUInt16LE(6) !== flags)
				throw new Error("ZIP local and central entry flags differ");
			const localNameLength = local.readUInt16LE(26);
			const localExtraLength = local.readUInt16LE(28);
			if (localOffset + 30 + localNameLength + localExtraLength > centralOffset)
				throw new Error("ZIP local entry overlaps the central directory");
			const localName = decodeArchiveName(
				readArchiveBytes(fd, localNameLength, localOffset + 30),
			);
			if (localName !== name)
				throw new Error("ZIP local and central entry names differ");
			validateZipExtraFields(
				readArchiveBytes(
					fd,
					localExtraLength,
					localOffset + 30 + localNameLength,
				),
			);
			const origin = versionMadeBy >>> 8;
			const mode = externalAttributes >>> 16;
			const type =
				origin === 3
					? unixArchiveType(mode)
					: name.endsWith("/") && (externalAttributes & 0x10) !== 0
						? "directory"
						: "file";
			entries.push({ name, mode, type });
			offset = next;
		}
		if (offset !== central.length)
			throw new Error("ZIP central-directory size is inconsistent");
		return entries;
	} catch (error) {
		if (error instanceof RunnerError) throw error;
		throw new RunnerError(
			`unable to inspect artifact archive: ${error}`,
			"delivery/contract",
			"archive-inspection",
		);
	} finally {
		closeSync(fd);
	}
}

function validateZipEntries(archive) {
	return validateArchiveEntryTypes(inspectZipEntries(archive));
}

function resolveArtifactDirectory(input, options, ownership) {
	const metadata = lstatSync(input);
	if (metadata.isDirectory() && !metadata.isSymbolicLink())
		return realpathSync(input);
	if (!metadata.isFile() || metadata.isSymbolicLink()) {
		throw new RunnerError(
			"artifact input must be a regular archive or directory",
			"delivery/contract",
			"artifact-input",
		);
	}
	validateZipEntries(input);
	const extractRoot = mkdtempSync(
		join(tmpdir(), `rimecut-linux-artifact-${options.jobId}-`),
	);
	ownership.artifactExtractRoot = extractRoot;
	const result = spawnSync("unzip", ["-q", input, "-d", extractRoot], {
		encoding: "utf8",
		timeout: TIMEOUTS.artifact,
	});
	if (result.status !== 0) {
		throw new RunnerError(
			"artifact archive extraction failed",
			"delivery/contract",
			"archive-extraction",
			{ stderr: result.stderr.trim() },
		);
	}
	const candidates = [
		join(extractRoot, "ci-delivery/linux"),
		extractRoot,
	].filter((path) => existsSync(join(path, "artifact-manifest.json")));
	if (candidates.length !== 1) {
		throw new RunnerError(
			`expected one Linux delivery directory in archive, found ${candidates.length}`,
			"delivery/contract",
			"archive-extraction",
		);
	}
	return realpathSync(candidates[0]);
}

function runSync(command, args, options = {}) {
	const result = spawnSync(command, args, {
		cwd: options.cwd,
		env: options.env || process.env,
		encoding: "utf8",
		timeout: options.timeout,
		maxBuffer: 16 * 1024 * 1024,
		input: options.input,
	});
	if (options.stdout) writeFileSync(options.stdout, result.stdout || "");
	if (options.stderr) writeFileSync(options.stderr, result.stderr || "");
	if (result.error?.code === "ETIMEDOUT") {
		throw new RunnerError(
			`${options.label || command} timed out`,
			options.classification || "test/harness",
			options.category || "command-timeout",
		);
	}
	if (result.status !== 0) {
		throw new RunnerError(
			`${options.label || command} failed with status ${result.status}`,
			options.classification || "test/harness",
			options.category || "command",
			{ stderr: (result.stderr || "").trim() },
		);
	}
	return result.stdout.trim();
}

function verifyArtifact(directory, options, results) {
	const verifyLog = join(results, "artifact/verifier.log");
	const verifyError = join(results, "artifact/verifier.stderr.log");
	runSync("bun", artifactVerifierArgs("verify", options, directory), {
		timeout: TIMEOUTS.artifact,
		stdout: verifyLog,
		stderr: verifyError,
		label: "shared artifact verification",
		classification: "delivery/contract",
		category: "artifact-verification",
	});
	const appImage = runSync(
		"bun",
		artifactVerifierArgs("path", options, directory),
		{
			timeout: TIMEOUTS.artifact,
			stdout: join(results, "artifact/selected-appimage.txt"),
			stderr: join(results, "artifact/path.stderr.log"),
			label: "AppImage role resolution",
			classification: "delivery/contract",
			category: "artifact-selection",
		},
	);
	const canonicalDirectory = `${realpathSync(directory)}${sep}`;
	const canonicalAppImage = realpathSync(appImage);
	if (
		!canonicalAppImage.startsWith(canonicalDirectory) ||
		lstatSync(canonicalAppImage).isSymbolicLink()
	) {
		throw new RunnerError(
			"selected AppImage escapes the verified delivery directory",
			"delivery/contract",
			"artifact-selection",
		);
	}
	for (const name of ["artifact-manifest.json", "SHA256SUMS"]) {
		copyFileSync(join(directory, name), join(results, "artifact", name));
	}
	const manifest = JSON.parse(
		readFileSync(join(directory, "artifact-manifest.json"), "utf8"),
	);
	atomicJson(join(results, "artifact/selected-role.json"), {
		role: "appimage",
		name: basename(canonicalAppImage),
		size: statSync(canonicalAppImage).size,
		sha256: manifest.files.find((file) => file.role === "appimage")?.sha256,
		project: manifest.project,
		commit: manifest.commit,
		pipelineId: manifest.pipelineId,
		producerJobId: manifest.jobId,
	});
	return canonicalAppImage;
}

function ownershipPath(results) {
	return statePaths(results).ownership;
}

function saveOwnership(results, ownership) {
	atomicJson(ownershipPath(results), ownership);
}

export function readProcessIdentity(pid) {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const afterName = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return {
			pid: Number(pid),
			ppid: Number(afterName[1]),
			pgid: Number(afterName[2]),
			sid: Number(afterName[3]),
			startTicks: afterName[19],
			executable: readlinkSync(`/proc/${pid}/exe`),
			command: readFileSync(`/proc/${pid}/comm`, "utf8").trim(),
		};
	} catch {
		return null;
	}
}

function sameProcess(record, identity) {
	return Boolean(
		record?.pid &&
			record.startTicks &&
			identity?.pid === record.pid &&
			identity.startTicks === record.startTicks &&
			identity.pgid === record.pgid &&
			identity.sid === record.sid,
	);
}

function processAlive(record, readIdentity = readProcessIdentity) {
	return sameProcess(record, readIdentity(record?.pid));
}

function ownedProcess(pid, kind) {
	const identity = readProcessIdentity(pid);
	return {
		kind,
		pid,
		ppid: identity?.ppid,
		pgid: identity?.pgid,
		sid: identity?.sid,
		startTicks: identity?.startTicks,
		executable: identity?.executable,
		command: identity?.command,
		startedAt: new Date().toISOString(),
	};
}

function processIds() {
	return readdirSync("/proc", { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
		.map((entry) => Number(entry.name));
}

function processGroupMembers(pgid, readIdentity = readProcessIdentity) {
	return processIds()
		.map((pid) => readIdentity(pid))
		.filter((identity) => identity?.pgid === pgid);
}

function verifiedGroupSnapshot(record, identities) {
	const byPid = new Map(identities.map((identity) => [identity.pid, identity]));
	const leader = byPid.get(record.pid);
	if (!sameProcess(record, leader)) return null;
	for (const identity of identities) {
		if (
			identity.pgid !== record.pgid ||
			identity.sid !== record.sid ||
			!/^\d+$/.test(identity.startTicks || "") ||
			!identity.executable ||
			!identity.command
		)
			return null;
		if (
			/^\d+$/.test(record.startTicks || "") &&
			BigInt(identity.startTicks) < BigInt(record.startTicks)
		)
			return null;
		if (identity.pid === record.pid) continue;
		const visited = new Set([identity.pid]);
		let parentPid = identity.ppid;
		while (parentPid !== record.pid) {
			const parent = byPid.get(parentPid);
			if (!parent || visited.has(parent.pid)) return null;
			visited.add(parent.pid);
			parentPid = parent.ppid;
		}
	}
	return identities.map((identity) => ({
		pid: identity.pid,
		ppid: identity.ppid,
		pgid: identity.pgid,
		sid: identity.sid,
		startTicks: identity.startTicks,
		executable: identity.executable,
		command: identity.command,
	}));
}

function matchesVerifiedMembers(record, identities) {
	if (!Array.isArray(record.verifiedMembers) || !record.verifiedMembers.length)
		return false;
	const verified = new Map(
		record.verifiedMembers.map((identity) => [identity.pid, identity]),
	);
	return identities.every((identity) => {
		const expected = verified.get(identity.pid);
		return Boolean(
			expected &&
				identity.pgid === record.pgid &&
				identity.sid === record.sid &&
				identity.startTicks === expected.startTicks &&
				identity.executable === expected.executable &&
				identity.command === expected.command,
		);
	});
}

function wait(milliseconds) {
	return new Promise((resolveWait) => setTimeout(resolveWait, milliseconds));
}

export function createCancellationController(onFirstSignal = () => {}) {
	let signalName = null;
	let cleanupPromise = null;
	let resolveCancellation;
	const whenCancelled = new Promise((resolveCancelled) => {
		resolveCancellation = resolveCancelled;
	});
	return {
		get signalName() {
			return signalName;
		},
		whenCancelled,
		cancel(signal) {
			if (signalName) return false;
			signalName = signal;
			onFirstSignal(signal);
			resolveCancellation(signal);
			return true;
		},
		checkpoint() {
			if (signalName)
				throw new RunnerError(
					`received ${signalName}`,
					"test/harness",
					"signal",
				);
		},
		cleanupOnce(cleanup) {
			cleanupPromise ??= Promise.resolve().then(() => cleanup(signalName));
			return cleanupPromise;
		},
	};
}

export async function runGuarded(cancellation, action) {
	cancellation.checkpoint();
	const value = await action();
	await new Promise((resolveTurn) => setImmediate(resolveTurn));
	cancellation.checkpoint();
	return value;
}

export async function stopOwnedGroup(
	record,
	actions,
	gracefulMs = TIMEOUTS.gracefulStop,
	forcedMs = TIMEOUTS.forcedStop,
	operations = {},
) {
	if (!record?.pgid) return true;
	const readIdentity = operations.readIdentity || readProcessIdentity;
	const inspectGroup =
		operations.inspectGroup ||
		((pgid) => processGroupMembers(pgid, readIdentity));
	const signalGroup =
		operations.signalGroup || ((pgid, signal) => process.kill(-pgid, signal));
	const pause = operations.wait || wait;
	const members = () => inspectGroup(record.pgid);
	const refuseUnverifiedGroup = (remaining, reason) => {
		actions.push({
			kind: record.kind,
			pgid: record.pgid,
			action: "refused-unverified-process-group",
			reason,
			remaining: remaining.map((identity) => ({
				pid: identity.pid,
				ppid: identity.ppid,
				pgid: identity.pgid,
				sid: identity.sid,
				startTicks: identity.startTicks,
				executable: identity.executable,
				command: identity.command,
			})),
		});
		return false;
	};
	const authorize = () => {
		const current = members();
		if (current.length === 0) return { authorized: true, current };
		const leader = readIdentity(record.pid);
		if (sameProcess(record, leader)) {
			const snapshot = verifiedGroupSnapshot(record, current);
			if (!snapshot) return { authorized: false, current };
			record.verifiedMembers = snapshot;
			record.verifiedAt = new Date().toISOString();
			return { authorized: true, current };
		}
		return {
			authorized: matchesVerifiedMembers(record, current),
			current,
		};
	};
	let authorization = authorize();
	if (authorization.current.length === 0) return true;
	if (!authorization.authorized)
		return refuseUnverifiedGroup(
			authorization.current,
			"remaining members are not a verified launcher-owned group",
		);
	try {
		authorization = authorize();
		if (!authorization.authorized)
			return refuseUnverifiedGroup(
				authorization.current,
				"process group ownership changed before TERM",
			);
		if (authorization.current.length === 0) return true;
		signalGroup(record.pgid, "SIGTERM");
		actions.push({ kind: record.kind, pgid: record.pgid, signal: "TERM" });
	} catch (error) {
		if (error.code !== "ESRCH")
			actions.push({ kind: record.kind, error: String(error) });
	}
	const gracefulDeadline = Date.now() + gracefulMs;
	while (Date.now() < gracefulDeadline) {
		const remaining = members();
		if (remaining.length === 0) return true;
		await pause(100);
	}
	authorization = authorize();
	if (authorization.current.length === 0) return true;
	if (!authorization.authorized)
		return refuseUnverifiedGroup(
			authorization.current,
			"remaining members changed after TERM",
		);
	try {
		authorization = authorize();
		if (!authorization.authorized)
			return refuseUnverifiedGroup(
				authorization.current,
				"process group ownership changed before KILL",
			);
		if (authorization.current.length === 0) return true;
		signalGroup(record.pgid, "SIGKILL");
		actions.push({ kind: record.kind, pgid: record.pgid, signal: "KILL" });
	} catch (error) {
		if (error.code !== "ESRCH")
			actions.push({ kind: record.kind, error: String(error) });
	}
	const forcedDeadline = Date.now() + forcedMs;
	while (Date.now() < forcedDeadline) {
		remaining = members();
		if (remaining.length === 0) return true;
		await pause(100);
	}
	return members().length === 0;
}

function captureProcesses(results, name, ownership) {
	const result = spawnSync(
		"ps",
		["-eo", "pid=,ppid=,pgid=,sid=,lstart=,args="],
		{ encoding: "utf8" },
	);
	const pgids = new Set(
		Object.values(ownership.processes || {})
			.map((record) => record?.pgid)
			.filter(Boolean),
	);
	const lines = (result.stdout || "").split("\n").filter((line) => {
		const fields = line.trim().split(/\s+/);
		return fields.length > 2 && pgids.has(Number(fields[2]));
	});
	writeFileSync(
		join(results, `cleanup/${name}-process-tree.log`),
		`${lines.join("\n")}\n`,
	);
}

export function probeWebdriverPortResidue(port, runCommand = spawnSync) {
	const result = runCommand("ss", ["-H", "-ltn", `sport = :${port}`], {
		encoding: "utf8",
	});
	if (result.error || result.status !== 0) {
		return {
			listening: false,
			error: String(result.error || `ss exited ${result.status}`),
		};
	}
	const listeners = (result.stdout || "")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line && !/^State\s+Recv-Q\s+Send-Q(?:\s|$)/i.test(line));
	return { listening: listeners.length > 0, listeners };
}

async function cleanupResults(results, originalStatus, signalName = null) {
	const paths = statePaths(results);
	const previousCleanup = existsSync(paths.cleanup)
		? JSON.parse(readFileSync(paths.cleanup, "utf8"))
		: null;
	let ownership = { processes: {} };
	if (existsSync(paths.ownership))
		ownership = JSON.parse(readFileSync(paths.ownership, "utf8"));
	const actions = [];
	const residue = {};
	let cleanupFailed = false;
	if (existsSync(results)) captureProcesses(results, "pre-cleanup", ownership);
	for (const kind of ["wdio", "app", "dbus", "xvfb"]) {
		const stopped = await stopOwnedGroup(ownership.processes?.[kind], actions);
		saveOwnership(results, ownership);
		residue[`${kind}Group`] = !stopped;
		if (!stopped) cleanupFailed = true;
	}
	if (ownership.port) {
		const portProbe = probeWebdriverPortResidue(ownership.port);
		if (portProbe.error) {
			residue.webdriverPortProbeError = portProbe.error;
			cleanupFailed = true;
		}
		residue.webdriverPort = portProbe.listening;
		if (residue.webdriverPort) cleanupFailed = true;
	}
	for (const [key, path] of Object.entries({
		displaySocket: ownership.displaySocket,
		displayLock: ownership.displayLock,
		dbusSocket: ownership.dbusSocket,
	})) {
		residue[key] = Boolean(path && existsSync(path));
		if (residue[key]) cleanupFailed = true;
	}
	for (const key of ["testRoot", "artifactExtractRoot"]) {
		const path = ownership[key];
		if (!path || !existsSync(path)) continue;
		const marker = key === "testRoot" ? join(path, "owned.marker") : null;
		const safePrefix =
			key === "testRoot"
				? `rimecut-linux-e2e-${ownership.jobId}-`
				: `rimecut-linux-artifact-${ownership.jobId}-`;
		if (
			!realpathSync(path).startsWith(`${realpathSync(tmpdir())}${sep}`) ||
			!basename(path).startsWith(safePrefix) ||
			(marker && !existsSync(marker))
		) {
			actions.push({ kind: key, path, action: "refused-unsafe-removal" });
			cleanupFailed = true;
			continue;
		}
		rmSync(path, { recursive: true, force: false });
		actions.push({ kind: key, path, action: "removed" });
		residue[key] = existsSync(path);
		if (residue[key]) cleanupFailed = true;
	}
	if (existsSync(results)) captureProcesses(results, "post-cleanup", ownership);
	const finalStatus =
		originalStatus === 0 && cleanupFailed ? 1 : originalStatus;
	const cleanupRecord = {
		timestamp: new Date().toISOString(),
		originalStatus,
		finalStatus,
		signal: signalName,
		reachedState: existsSync(paths.state) ? currentState(results) : "INIT",
		invocationCount: (previousCleanup?.invocationCount || 0) + 1,
		actions: [...(previousCleanup?.actions || []), ...actions],
		residue,
		cleanupPassed: !cleanupFailed,
	};
	atomicJson(paths.cleanup, cleanupRecord);
	if (!cleanupFailed && currentState(results) !== "CLEANUP_FINISHED")
		transition(results, "CLEANUP_FINISHED");
	return finalStatus;
}

function createTestRoot(options, results, ownership) {
	const root = mkdtempSync(
		join(tmpdir(), `rimecut-linux-e2e-${options.jobId}-`),
	);
	writeFileSync(join(root, "owned.marker"), `${options.jobId}\n`, {
		mode: 0o600,
		flag: "wx",
	});
	for (const path of [
		"home",
		"home/config",
		"home/cache",
		"home/data",
		"home/state",
		"runtime",
		"data/default",
		"data/e2e",
		"fixtures",
		"extract",
		"pids",
		"locks",
	])
		mkdirSync(join(root, path), { recursive: true, mode: 0o700 });
	chmodSync(join(root, "home"), 0o700);
	chmodSync(join(root, "runtime"), 0o700);
	ownership.testRoot = root;
	ownership.jobId = options.jobId;
	ownership.processes = {};
	saveOwnership(results, ownership);
	return root;
}

function preflightEnvironment(results, options) {
	writeInventory(results, options);
	const missing = missingRuntimeCommands();
	atomicJson(join(results, "preflight/required-commands.json"), {
		required: RUNTIME_COMMANDS,
		missing,
	});
	if (!missing.includes("rimecut-linux-desktop-doctor")) {
		runSync("rimecut-linux-desktop-doctor", [], {
			timeout: TIMEOUTS.preflight,
			stdout: join(results, "preflight/image-doctor.log"),
			stderr: join(results, "preflight/image-doctor.stderr.log"),
			label: "Linux desktop image doctor",
			classification: "image/environment",
			category: "image-doctor",
		});
	}
	if (missing.length) {
		throw new RunnerError(
			`required image commands are missing: ${missing.join(", ")}`,
			"image/environment",
			"environment-validation",
			{ missing },
		);
	}
	for (const element of [
		"qtdemux",
		"h264parse",
		"avdec_h264",
		"videoconvert",
		"fakesink",
	]) {
		runSync("gst-inspect-1.0", [element], {
			timeout: TIMEOUTS.preflight,
			stdout: join(results, `preflight/gst-${element}.log`),
			stderr: join(results, `preflight/gst-${element}.stderr.log`),
			label: `GStreamer element ${element}`,
			classification: "image/environment",
			category: "gstreamer-preflight",
		});
	}
}

function verifyFixtures(root, results) {
	for (const [name, expectedHash] of FIXTURES) {
		const source = join(FIXTURE_SOURCE, name);
		const destination = join(root, "fixtures", name);
		copyFileSync(source, destination, constants.COPYFILE_EXCL);
		const hash = runSync("sha256sum", [destination], {
			timeout: TIMEOUTS.preflight,
			label: `fixture checksum ${name}`,
			classification: "image/environment",
			category: "fixture-preflight",
		}).split(/\s+/)[0];
		if (hash !== expectedHash) {
			throw new RunnerError(
				`fixture identity mismatch: ${name}`,
				"image/environment",
				"fixture-preflight",
				{ expectedHash, actualHash: hash },
			);
		}
		runSync(
			"ffprobe",
			[
				"-v",
				"error",
				"-show_streams",
				"-show_format",
				"-of",
				"json",
				destination,
			],
			{
				timeout: TIMEOUTS.preflight,
				stdout: join(results, `preflight/${name}.ffprobe.json`),
				stderr: join(results, `preflight/${name}.ffprobe.stderr.log`),
				label: `ffprobe ${name}`,
				classification: "image/environment",
				category: "fixture-preflight",
			},
		);
		runSync(
			"gst-launch-1.0",
			[
				"-v",
				"filesrc",
				`location=${destination}`,
				"!",
				"qtdemux",
				"!",
				"h264parse",
				"!",
				"avdec_h264",
				"!",
				"videoconvert",
				"!",
				"fakesink",
				"sync=false",
			],
			{
				timeout: TIMEOUTS.preflight,
				stdout: join(results, `preflight/${name}.gstreamer.log`),
				stderr: join(results, `preflight/${name}.gstreamer.stderr.log`),
				label: `GStreamer decode ${name}`,
				classification: "image/environment",
				category: "fixture-preflight",
			},
		);
	}
}

function extractAppImage(appImage, root, results) {
	const copy = join(root, "RimeCut.AppImage");
	copyFileSync(appImage, copy, constants.COPYFILE_EXCL);
	chmodSync(copy, 0o700);
	runSync(copy, ["--appimage-extract"], {
		cwd: join(root, "extract"),
		timeout: TIMEOUTS.extract,
		stdout: join(results, "preflight/appimage-extract.log"),
		stderr: join(results, "preflight/appimage-extract.stderr.log"),
		label: "AppImage extraction",
		classification: "package/product",
		category: "appimage-extraction",
	});
	const squashRoot = realpathSync(join(root, "extract/squashfs-root"));
	const appRun = realpathSync(join(squashRoot, "AppRun"));
	if (!appRun.startsWith(`${squashRoot}${sep}`)) {
		throw new RunnerError(
			"AppRun resolves outside squashfs-root",
			"package/product",
			"appimage-extraction",
		);
	}
	accessSync(appRun, constants.X_OK);
	const loaderLog = join(results, "preflight/dynamic-loader.log");
	const loader = spawnSync(
		"bash",
		[
			"-lc",
			'find . -type f -perm /111 -print0 | while IFS= read -r -d \'\' file; do if file -b "$file" | grep -q ELF; then printf \'\n### %s\n\' "$file"; ldd "$file"; fi; done',
		],
		{
			cwd: squashRoot,
			encoding: "utf8",
			timeout: TIMEOUTS.preflight,
			maxBuffer: 32 * 1024 * 1024,
		},
	);
	writeFileSync(loaderLog, `${loader.stdout || ""}${loader.stderr || ""}`);
	if (loader.status !== 0 || /not found/i.test(loader.stdout || "")) {
		throw new RunnerError(
			"extracted application dynamic loader closure failed",
			"package/product",
			"loader-preflight",
		);
	}
	return appRun;
}

function spawnOwned(command, args, options, ownership, kind, results) {
	const stdout = openSync(options.stdout, "a", 0o600);
	const stderr = openSync(options.stderr, "a", 0o600);
	let child;
	try {
		child = spawn(command, args, {
			cwd: options.cwd,
			env: options.env,
			detached: true,
			stdio: ["ignore", stdout, stderr, ...(options.extraStdio || [])],
		});
	} finally {
		closeSync(stdout);
		closeSync(stderr);
	}
	const record = ownedProcess(child.pid, kind);
	ownership.processes[kind] = record;
	saveOwnership(results, ownership);
	if (
		!record.startTicks ||
		record.pgid !== record.pid ||
		record.sid !== record.pid
	) {
		throw new RunnerError(
			`unable to record ${kind} process identity`,
			"test/harness",
			"process-ownership",
		);
	}
	return child;
}

async function waitUntil(
	label,
	timeout,
	parentRecord,
	probe,
	cancellation = null,
) {
	const deadline = Date.now() + timeout;
	let lastError = "";
	while (Date.now() < deadline) {
		cancellation?.checkpoint();
		if (parentRecord && !processAlive(parentRecord)) {
			throw new RunnerError(
				`${label} parent process exited`,
				"package/product",
				`${label}-readiness`,
			);
		}
		try {
			if (await probe()) return;
		} catch (error) {
			if (error instanceof RunnerError) throw error;
			lastError = String(error);
		}
		await wait(250);
	}
	throw new RunnerError(
		`${label} timed out`,
		"image/environment",
		`${label}-timeout`,
		{ lastError },
	);
}

async function startDisplay(root, results, ownership, cancellation) {
	const xauth = join(root, "xauth");
	const cookie = runSync("mcookie", [], {
		label: "Xauthority cookie",
		classification: "image/environment",
		category: "display-preflight",
	});
	writeFileSync(xauth, "", { mode: 0o600 });
	// A wildcard-family record lets -displayfd choose the display while Xvfb
	// still loads the private cookie before accepting its first client.
	const binaryRecord = `ffff0000000000124d49542d4d414749432d434f4f4b49452d310010${cookie}`;
	runSync("xauth", ["-f", xauth, "nmerge", "-"], {
		env: process.env,
		label: "Xauthority setup",
		classification: "image/environment",
		category: "display-authorization",
		input: `${binaryRecord}\n`,
	});
	const displayFile = join(root, "locks/display-number");
	const displayFd = openSync(displayFile, "w", 0o600);
	const xvfbLog = openSync(join(results, "runtime/xvfb.log"), "a", 0o600);
	let child;
	try {
		child = spawn(
			"Xvfb",
			[
				"-displayfd",
				"3",
				"-auth",
				xauth,
				"-screen",
				"0",
				"1280x720x24",
				"-nolisten",
				"tcp",
			],
			{
				detached: true,
				stdio: ["ignore", xvfbLog, xvfbLog, displayFd],
			},
		);
	} finally {
		closeSync(xvfbLog);
		closeSync(displayFd);
	}
	ownership.processes.xvfb = ownedProcess(child.pid, "xvfb");
	saveOwnership(results, ownership);
	if (
		!ownership.processes.xvfb.startTicks ||
		ownership.processes.xvfb.pgid !== child.pid ||
		ownership.processes.xvfb.sid !== child.pid
	)
		throw new RunnerError(
			"unable to record Xvfb process identity",
			"test/harness",
			"process-ownership",
		);
	await waitUntil(
		"Xvfb display allocation",
		TIMEOUTS.display,
		ownership.processes.xvfb,
		() => existsSync(displayFile) && readFileSync(displayFile, "utf8").trim(),
		cancellation,
	);
	const displayNumber = readFileSync(displayFile, "utf8").trim();
	if (!/^\d+$/.test(displayNumber))
		throw new RunnerError(
			`invalid Xvfb display: ${displayNumber}`,
			"image/environment",
			"display-allocation",
		);
	const display = `:${displayNumber}`;
	const displaySocket = `/tmp/.X11-unix/X${displayNumber}`;
	await waitUntil(
		"Xvfb readiness",
		TIMEOUTS.display,
		ownership.processes.xvfb,
		() => {
			if (!existsSync(displaySocket)) return false;
			const probe = spawnSync("xdpyinfo", ["-display", display], {
				env: { ...process.env, DISPLAY: display, XAUTHORITY: xauth },
				encoding: "utf8",
			});
			if (probe.status === 0)
				writeFileSync(join(results, "runtime/xdpyinfo.log"), probe.stdout);
			return probe.status === 0;
		},
		cancellation,
	);
	ownership.display = display;
	ownership.xauthority = xauth;
	ownership.displaySocket = displaySocket;
	ownership.displayLock = `/tmp/.X${displayNumber}-lock`;
	saveOwnership(results, ownership);
	runSync("glxinfo", ["-B"], {
		env: { ...process.env, DISPLAY: display, XAUTHORITY: xauth },
		stdout: join(results, "runtime/glxinfo.log"),
		stderr: join(results, "runtime/glxinfo.stderr.log"),
		label: "software renderer probe",
		classification: "image/environment",
		category: "renderer-preflight",
	});
}

async function startDbus(root, results, ownership, cancellation) {
	const socket = join(root, "runtime/dbus-session");
	const addressFile = join(root, "locks/dbus-address");
	const pidFile = join(root, "pids/dbus.pid");
	const addressFd = openSync(addressFile, "w", 0o600);
	const pidFd = openSync(pidFile, "w", 0o600);
	const dbusLog = openSync(join(results, "runtime/dbus.log"), "a", 0o600);
	let child;
	try {
		child = spawn(
			"dbus-daemon",
			[
				"--session",
				"--nofork",
				`--address=unix:path=${socket}`,
				"--print-address=3",
				"--print-pid=4",
			],
			{
				detached: true,
				stdio: ["ignore", dbusLog, dbusLog, addressFd, pidFd],
			},
		);
	} finally {
		closeSync(dbusLog);
		closeSync(addressFd);
		closeSync(pidFd);
	}
	ownership.processes.dbus = ownedProcess(child.pid, "dbus");
	ownership.dbusSocket = socket;
	saveOwnership(results, ownership);
	if (
		!ownership.processes.dbus.startTicks ||
		ownership.processes.dbus.pgid !== child.pid ||
		ownership.processes.dbus.sid !== child.pid
	)
		throw new RunnerError(
			"unable to record DBus process identity",
			"test/harness",
			"process-ownership",
		);
	await waitUntil(
		"DBus readiness",
		TIMEOUTS.dbus,
		ownership.processes.dbus,
		() =>
			existsSync(socket) &&
			existsSync(addressFile) &&
			readFileSync(addressFile, "utf8").trim(),
		cancellation,
	);
	ownership.dbusAddress = readFileSync(addressFile, "utf8").trim();
	writeFileSync(
		join(results, "runtime/dbus-metadata.json"),
		`${JSON.stringify({ pid: child.pid, addressPath: addressFile, socket }, null, 2)}\n`,
	);
	saveOwnership(results, ownership);
}

export async function selectPort(port = 0) {
	return await new Promise((resolvePort, rejectPort) => {
		const server = createServer();
		server.unref();
		server.on("error", rejectPort);
		server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
			const address = server.address();
			const selectedPort =
				typeof address === "object" && address ? address.port : 0;
			let releasePromise = null;
			resolvePort({
				port: selectedPort,
				release() {
					releasePromise ??= new Promise((resolveRelease, rejectRelease) =>
						server.close((error) =>
							error ? rejectRelease(error) : resolveRelease(),
						),
					);
					return releasePromise;
				},
			});
		});
	});
}

function runtimeEnvironment(root, results, ownership, dataKind) {
	return {
		...process.env,
		HOME: join(root, "home"),
		XDG_RUNTIME_DIR: join(root, "runtime"),
		XDG_CONFIG_HOME: join(root, "home/config"),
		XDG_CACHE_HOME: join(root, "home/cache"),
		XDG_DATA_HOME: join(root, "home/data"),
		XDG_STATE_HOME: join(root, "home/state"),
		DISPLAY: ownership.display,
		XAUTHORITY: ownership.xauthority,
		DBUS_SESSION_BUS_ADDRESS: ownership.dbusAddress,
		LIBGL_ALWAYS_SOFTWARE: "1",
		WEBKIT_DISABLE_DMABUF_RENDERER: "1",
		G_MESSAGES_DEBUG: "all",
		GST_DEBUG: "2",
		GST_DEBUG_FILE: join(results, "runtime/gstreamer.log"),
		GST_DEBUG_NO_COLOR: "1",
		RIMECUT_E2E_ISOLATION: "1",
		RIMECUT_DATA_DIR: join(root, `data/${dataKind}`),
		RIMECUT_E2E_FIXTURES: join(root, "fixtures"),
		RIMECUT_E2E_RESULTS: results,
		RIMECUT_E2E_PLATFORM: "linux",
		RIMECUT_E2E_PORT: String(ownership.port),
		TAURI_WEBDRIVER_PORT: String(ownership.port),
	};
}

async function screenshotDisplay(results, name, env) {
	const result = spawnSync(
		"xwd",
		["-root", "-silent", "-out", join(results, name)],
		{ env, encoding: "utf8" },
	);
	if (result.status !== 0)
		writeFileSync(
			join(results, `${name}.error.txt`),
			`${result.stdout}${result.stderr}`,
		);
}

async function normalStart(
	appRun,
	root,
	results,
	ownership,
	portReservation,
	cancellation,
) {
	const env = runtimeEnvironment(root, results, ownership, "default");
	delete env.RIMECUT_E2E_WEBDRIVER;
	await portReservation.release();
	cancellation?.checkpoint();
	spawnOwned(
		appRun,
		[],
		{
			env,
			cwd: dirname(appRun),
			stdout: join(results, "default-startup/application.stdout.log"),
			stderr: join(results, "default-startup/application.stderr.log"),
		},
		ownership,
		"app",
		results,
	);
	const deadline = Date.now() + TIMEOUTS.normalStart;
	while (Date.now() < deadline) {
		cancellation?.checkpoint();
		if (!processAlive(ownership.processes.app))
			throw new RunnerError(
				"packaged application exited during normal startup",
				"package/product",
				"normal-startup",
			);
		const probe = spawnSync(
			"ss",
			["-H", "-ltn", `sport = :${ownership.port}`],
			{ encoding: "utf8" },
		);
		appendJson(join(results, "default-startup/port-probes.jsonl"), {
			timestamp: new Date().toISOString(),
			listening: Boolean(probe.stdout.trim()),
			probeStatus: probe.status,
		});
		if (probe.status !== 0)
			throw new RunnerError(
				"unable to prove normal-start WebDriver port is closed",
				"image/environment",
				"normal-start-security",
			);
		if (probe.stdout.trim())
			throw new RunnerError(
				"normal startup exposed the E2E WebDriver port",
				"package/product",
				"normal-start-security",
			);
		await wait(500);
	}
	captureProcesses(results, "normal-start", ownership);
	await screenshotDisplay(results, "default-startup/display.xwd", env);
	const actions = [];
	const stopped = await stopOwnedGroup(ownership.processes.app, actions);
	saveOwnership(results, ownership);
	if (!stopped)
		throw new RunnerError(
			"normal application process group did not stop",
			"cleanup",
			"normal-stop",
		);
	delete ownership.processes.app;
	saveOwnership(results, ownership);
}

async function e2eStart(
	appRun,
	root,
	results,
	ownership,
	portReservation,
	cancellation,
) {
	const env = {
		...runtimeEnvironment(root, results, ownership, "e2e"),
		RIMECUT_E2E_WEBDRIVER: "1",
	};
	await portReservation.release();
	cancellation?.checkpoint();
	spawnOwned(
		appRun,
		[],
		{
			env,
			cwd: dirname(appRun),
			stdout: join(results, "runtime/application.stdout.log"),
			stderr: join(results, "runtime/application.stderr.log"),
		},
		ownership,
		"app",
		results,
	);
	return env;
}

export function verifyWebdriverListenerOwnership(
	sockets,
	port,
	appRecord,
	readIdentity = readProcessIdentity,
) {
	const leader = readIdentity(appRecord?.pid);
	if (!sameProcess(appRecord, leader)) {
		throw new RunnerError(
			"cannot prove WebDriver ownership because App leader identity changed",
			"package/product",
			"webdriver-security",
		);
	}
	const lines = sockets.split(/\r?\n/).filter(Boolean);
	const expectedAddress = `127.0.0.1:${port}`;
	const localAddress = lines[0]?.trim().split(/\s+/)[3];
	if (lines.length !== 1 || localAddress !== expectedAddress) {
		throw new RunnerError(
			"WebDriver listener is not exclusively loopback IPv4",
			"package/product",
			"webdriver-security",
		);
	}
	const listenerPids = [
		...new Set(
			[...lines[0].matchAll(/\bpid=(\d+)\b/g)].map((match) => Number(match[1])),
		),
	];
	if (!listenerPids.length) {
		throw new RunnerError(
			"WebDriver listener PID ownership is unavailable",
			"package/product",
			"webdriver-security",
		);
	}
	for (const pid of listenerPids) {
		const identity = readIdentity(pid);
		if (
			!identity ||
			identity.pgid !== appRecord.pgid ||
			identity.sid !== appRecord.sid
		) {
			throw new RunnerError(
				`WebDriver listener PID ${pid} is outside the owned App process group`,
				"package/product",
				"webdriver-security",
				{ app: appRecord, listener: identity },
			);
		}
	}
	return { listenerPids, appLeader: leader };
}

async function waitForWebdriver(results, ownership, cancellation) {
	const waitLog = join(results, "runtime/webdriver-wait.log");
	await waitUntil(
		"embedded WebDriver",
		TIMEOUTS.webdriver,
		ownership.processes.app,
		() => {
			cancellation?.checkpoint();
			const result = spawnSync(
				"curl",
				[
					"-fsS",
					"--max-time",
					"2",
					`http://127.0.0.1:${ownership.port}/status`,
				],
				{ encoding: "utf8" },
			);
			writeFileSync(
				waitLog,
				`${new Date().toISOString()} status=${result.status}\n${result.stderr || ""}`,
				{ flag: "a" },
			);
			if (result.status !== 0) return false;
			const socketProbe = spawnSync(
				"ss",
				["-H", "-ltnp", `sport = :${ownership.port}`],
				{ encoding: "utf8" },
			);
			writeFileSync(
				join(results, "runtime/webdriver-socket.log"),
				`${socketProbe.stdout || ""}${socketProbe.stderr || ""}`,
			);
			if (socketProbe.status !== 0)
				throw new RunnerError(
					"unable to inspect WebDriver socket ownership",
					"image/environment",
					"webdriver-security",
				);
			verifyWebdriverListenerOwnership(
				socketProbe.stdout,
				ownership.port,
				ownership.processes.app,
			);
			writeFileSync(
				join(results, "runtime/webdriver-status.json"),
				result.stdout,
			);
			return true;
		},
		cancellation,
	);
}

async function runWdio(results, ownership, env, cancellation) {
	const uiRoot = join(REPO_ROOT, "tests/ui_automation");
	runSync("bun", ["install", "--frozen-lockfile"], {
		cwd: uiRoot,
		env,
		timeout: TIMEOUTS.preflight,
		stdout: join(results, "runtime/bun-install.log"),
		stderr: join(results, "runtime/bun-install.stderr.log"),
		label: "frozen WebdriverIO dependency installation",
		classification: "test/harness",
		category: "harness-dependencies",
	});
	await new Promise((resolveTurn) => setImmediate(resolveTurn));
	cancellation.checkpoint();
	const wdioEnv = {
		...env,
		RIMECUT_E2E_JUNIT_DIR: join(results, "junit"),
		RIMECUT_E2E_DIAGNOSTICS_DIR: join(results, "screenshots-and-page-state"),
		RIMECUT_E2E_SINGLE_SESSION: "1",
		RIMECUT_E2E_PACKAGED_LINUX: "1",
	};
	const child = spawnOwned(
		"bun",
		["run", "test"],
		{
			cwd: uiRoot,
			env: wdioEnv,
			stdout: join(results, "runtime/wdio.log"),
			stderr: join(results, "runtime/wdio.stderr.log"),
		},
		ownership,
		"wdio",
		results,
	);
	let timer;
	const completion = new Promise((resolveStatus) => {
		timer = setTimeout(async () => {
			const actions = [];
			await stopOwnedGroup(ownership.processes.wdio, actions);
			resolveStatus({ timeout: true, status: null });
		}, TIMEOUTS.wdio);
		child.once("exit", (code, signal) => {
			clearTimeout(timer);
			resolveStatus({ timeout: false, status: code, signal });
		});
	});
	const status = await Promise.race([
		completion,
		cancellation.whenCancelled.then((signal) => ({
			cancelled: true,
			signal,
		})),
	]);
	if (status.cancelled) {
		clearTimeout(timer);
		cancellation.checkpoint();
	}
	delete ownership.processes.wdio;
	saveOwnership(results, ownership);
	if (status.timeout)
		throw new RunnerError(
			"WebdriverIO invocation timed out",
			"test/harness",
			"wdio-timeout",
		);
	if (status.status !== 0)
		throw new RunnerError(
			`WebdriverIO failed with status ${status.status ?? status.signal}`,
			"test/harness",
			"wdio-test",
		);
}

async function captureFinalDiagnostics(results, ownership, env) {
	captureProcesses(results, "final-runtime", ownership);
	runSync("ss", ["-ltnp"], {
		stdout: join(results, "runtime/socket-table.log"),
		stderr: join(results, "runtime/socket-table.stderr.log"),
		label: "socket diagnostics",
		classification: "test/harness",
		category: "diagnostics",
	});
	await screenshotDisplay(
		results,
		"screenshots-and-page-state/final-display.xwd",
		env,
	);
}

async function run(options) {
	prepareResults(options.results);
	transition(options.results, "INIT", { jobId: options.jobId });
	const ownership = { jobId: options.jobId, processes: {} };
	saveOwnership(options.results, ownership);
	let originalStatus = 1;
	let portReservation = null;
	const cancellation = createCancellationController((signal) => {
		recordFirstFailure(
			options.results,
			new RunnerError(`received ${signal}`, "test/harness", "signal"),
		);
	});
	const signalHandlers = new Map();
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
		const handler = () => cancellation.cancel(signal);
		signalHandlers.set(signal, handler);
		process.once(signal, handler);
	}
	const guarded = (action) => runGuarded(cancellation, action);
	const move = (state, details = {}) => {
		cancellation.checkpoint();
		transition(options.results, state, details);
	};
	try {
		const artifactDirectory = await guarded(() => {
			if (!existsSync(options.artifactInput))
				throw new RunnerError(
					`artifact input does not exist: ${options.artifactInput}`,
					"delivery/contract",
					"artifact-input",
				);
			return resolveArtifactDirectory(
				options.artifactInput,
				options,
				ownership,
			);
		});
		saveOwnership(options.results, ownership);
		const appImage = await guarded(() =>
			verifyArtifact(artifactDirectory, options, options.results),
		);
		move("ARTIFACT_VERIFIED", {
			artifactDirectory,
			appImageName: basename(appImage),
		});
		const root = await guarded(() =>
			createTestRoot(options, options.results, ownership),
		);
		move("ROOT_CREATED", { root });
		await guarded(() => preflightEnvironment(options.results, options));
		move("IMAGE_PREFLIGHT_PASSED");
		await guarded(() => verifyFixtures(root, options.results));
		move("FIXTURES_VERIFIED");
		const appRun = await guarded(() =>
			extractAppImage(appImage, root, options.results),
		);
		move("APPIMAGE_EXTRACTED", {
			appRun: relative(root, appRun),
		});
		await guarded(() =>
			startDisplay(root, options.results, ownership, cancellation),
		);
		move("DISPLAY_READY", {
			display: ownership.display,
		});
		await guarded(() =>
			startDbus(root, options.results, ownership, cancellation),
		);
		move("DBUS_READY", {
			dbusSocket: relative(root, ownership.dbusSocket),
		});
		cancellation.checkpoint();
		portReservation = await selectPort();
		cancellation.checkpoint();
		ownership.port = portReservation.port;
		if (
			!Number.isInteger(ownership.port) ||
			ownership.port < 1 ||
			ownership.port > 65535
		)
			throw new RunnerError(
				"invalid allocated WebDriver port",
				"test/harness",
				"port-allocation",
			);
		saveOwnership(options.results, ownership);
		await guarded(() =>
			normalStart(
				appRun,
				root,
				options.results,
				ownership,
				portReservation,
				cancellation,
			),
		);
		move("NORMAL_START_PROVED");
		move("NORMAL_STOPPED");
		cancellation.checkpoint();
		portReservation = await (async () => {
			try {
				return await selectPort(ownership.port);
			} catch (error) {
				throw new RunnerError(
					"WebDriver port reservation was lost before E2E launch",
					"test/harness",
					"port-allocation",
					{ error: String(error) },
				);
			}
		})();
		cancellation.checkpoint();
		const env = await guarded(() =>
			e2eStart(
				appRun,
				root,
				options.results,
				ownership,
				portReservation,
				cancellation,
			),
		);
		move("E2E_APP_STARTED", { port: ownership.port });
		await guarded(() =>
			waitForWebdriver(options.results, ownership, cancellation),
		);
		move("WEBDRIVER_READY", { port: ownership.port });
		await guarded(() => runWdio(options.results, ownership, env, cancellation));
		move("WDIO_FINISHED");
		await guarded(() =>
			captureFinalDiagnostics(options.results, ownership, env),
		);
		move("DIAGNOSTICS_CAPTURED");
		originalStatus = 0;
	} catch (error) {
		const failure = recordFirstFailure(options.results, error);
		ensureFailureDiagnostics(options.results, failure);
		writeFileSync(
			join(options.results, "runtime/runner-error.log"),
			`${error.stack || error}\n`,
		);
	} finally {
		const statusBeforeCleanup = originalStatus;
		originalStatus = await cancellation.cleanupOnce(async (signal) => {
			try {
				await portReservation?.release();
			} catch (error) {
				recordFirstFailure(
					options.results,
					new RunnerError(
						`WebDriver port reservation release failed: ${error}`,
						"cleanup",
						"cleanup",
					),
				);
			}
			return cleanupResults(options.results, originalStatus, signal);
		});
		if (statusBeforeCleanup === 0 && originalStatus !== 0) {
			const failure = recordFirstFailure(
				options.results,
				new RunnerError("owned runtime cleanup failed", "cleanup", "cleanup"),
			);
			ensureFailureDiagnostics(options.results, failure);
		}
		for (const [signal, handler] of signalHandlers)
			process.removeListener(signal, handler);
	}
	return originalStatus;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
	const options = parseOptions(argv, env);
	if (options.command === "cleanup") {
		if (!existsSync(options.results))
			throw new RunnerError(
				`results directory does not exist: ${options.results}`,
				"cleanup",
				"cleanup-only",
			);
		const cleanupPath = statePaths(options.results).cleanup;
		const priorStatus = existsSync(cleanupPath)
			? JSON.parse(readFileSync(cleanupPath, "utf8")).originalStatus
			: 0;
		return cleanupResults(options.results, priorStatus, null);
	}
	return run(options);
}

if (
	process.argv[1] &&
	pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
	main()
		.then((status) => process.exit(status))
		.catch((error) => {
			console.error(`run-packaged-linux: ${error.stack || error}`);
			process.exit(1);
		});
}
