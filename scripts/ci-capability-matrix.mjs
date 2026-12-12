#!/usr/bin/env node

import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { argv } from "node:process";
import { fileURLToPath } from "node:url";

const CAPABILITY_MATRIX_PLATFORMS = [
	"web",
	"tauri-windows",
	"tauri-macos",
	"tauri-linux",
	"tauri-ios",
	"tauri-android",
];
const CAPABILITY_MATRIX_PROFILES = Object.freeze({
	windows: Object.freeze(["tauri-windows"]),
	all: CAPABILITY_MATRIX_PLATFORMS,
});

function fail(message) {
	throw new Error(`capability matrix: ${message}`);
}

function validateReport(report, expectedCommit) {
	if (!report || typeof report !== "object" || Array.isArray(report)) {
		fail("each result must be an object");
	}
	if (report.schemaVersion !== 1) fail("unsupported schema version");
	if (!CAPABILITY_MATRIX_PLATFORMS.includes(report.platform)) {
		fail(`unsupported platform: ${report.platform ?? "<missing>"}`);
	}
	if (report.commitSha !== expectedCommit) {
		fail(`commit mismatch for ${report.platform}`);
	}
	for (const field of ["pipelineId", "jobId", "capturedAt"]) {
		if (typeof report[field] !== "string" || report[field].length === 0) {
			fail(`missing ${field} for ${report.platform}`);
		}
	}
	if (Number.isNaN(Date.parse(report.capturedAt))) {
		fail(`invalid capturedAt for ${report.platform}`);
	}
	if (
		!report.runtime ||
		typeof report.runtime !== "object" ||
		typeof report.runtime.userAgent !== "string" ||
		typeof report.runtime.url !== "string"
	) {
		fail(`missing runtime provenance for ${report.platform}`);
	}
	const capabilities = report.capabilities;
	if (!capabilities || typeof capabilities !== "object") {
		fail(`missing capabilities for ${report.platform}`);
	}
	if (
		typeof capabilities.webgpu?.available !== "boolean" ||
		typeof capabilities.wasm?.available !== "boolean" ||
		typeof capabilities.wasm?.simd !== "boolean" ||
		typeof capabilities.wasm?.threads !== "boolean" ||
		typeof capabilities.webcodecs?.available !== "boolean" ||
		typeof capabilities.webcodecs?.h264Decode !== "boolean" ||
		typeof capabilities.webcodecs?.h265Decode !== "boolean" ||
		!["hw", "sw", "unsupported"].includes(capabilities.webcodecs?.h264Encode) ||
		!["hw", "sw", "unsupported"].includes(capabilities.webcodecs?.h265Encode) ||
		typeof capabilities.offscreenCanvas !== "boolean" ||
		typeof capabilities.ortAsset !== "boolean" ||
		typeof capabilities.trackingModel !== "boolean"
	) {
		fail(`invalid capabilities for ${report.platform}`);
	}
	return report;
}

export function validateCapabilityMatrix(
	reports,
	{ commitSha, profile = "all" } = {},
) {
	if (!/^[0-9a-f]{40}$/i.test(commitSha ?? "")) {
		fail("expected a 40-character commitSha");
	}
	if (!Array.isArray(reports)) fail("results must be an array");
	const requiredPlatforms = CAPABILITY_MATRIX_PROFILES[profile];
	if (!requiredPlatforms) fail(`unsupported profile: ${profile}`);

	const resultsByPlatform = new Map();
	for (const report of reports) {
		const validated = validateReport(report, commitSha);
		if (resultsByPlatform.has(validated.platform)) {
			fail(`duplicate capability matrix platform: ${validated.platform}`);
		}
		resultsByPlatform.set(validated.platform, validated);
	}
	for (const platform of requiredPlatforms) {
		if (!resultsByPlatform.has(platform)) {
			fail(`missing capability matrix platform: ${platform}`);
		}
	}

	return {
		schemaVersion: 1,
		profile,
		commitSha,
		results: requiredPlatforms.map((platform) => resultsByPlatform.get(platform)),
	};
}

export function readCapabilityReports(rootDirectory) {
	const root = resolve(rootDirectory);
	if (!existsSync(root)) fail(`input directory does not exist: ${root}`);
	const reports = [];
	const walk = (directory) => {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name);
			if (entry.isDirectory()) walk(path);
			else if (entry.isFile() && entry.name.endsWith(".json")) {
				const value = JSON.parse(readFileSync(path, "utf8"));
				if (value?.schemaVersion === 1 && value?.platform) reports.push(value);
			}
		}
	};
	walk(root);
	return reports;
}

function option(name) {
	const index = argv.indexOf(name);
	const value = index < 0 ? undefined : argv[index + 1];
	if (!value || value.startsWith("--")) fail(`${name} requires a value`);
	return value;
}

if (argv[1] && resolve(argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		if (argv[2] !== "aggregate") {
			fail(
				"usage: ci-capability-matrix.mjs aggregate --profile windows|all --input DIR --output FILE --commit SHA",
			);
		}
		const input = option("--input");
		const output = resolve(option("--output"));
		const commitSha = option("--commit");
		const profile = argv.includes("--profile") ? option("--profile") : "all";
		const matrix = validateCapabilityMatrix(readCapabilityReports(input), {
			commitSha,
			profile,
		});
		mkdirSync(dirname(output), { recursive: true });
		writeFileSync(output, `${JSON.stringify(matrix, null, 2)}\n`);
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);
		process.exit(1);
	}
}

export { CAPABILITY_MATRIX_PLATFORMS, CAPABILITY_MATRIX_PROFILES };
