#!/usr/bin/env node

import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { basename, join, relative, resolve } from "node:path";
import { validateReleaseEvidenceDocuments } from "./generate-release-evidence.mjs";

function fail(message) {
	throw new Error(message);
}

function option(name, fallback) {
	const index = process.argv.indexOf(name);
	if (index < 0) return fallback;
	const value = process.argv[index + 1];
	if (!value || value.startsWith("--")) fail(`${name} requires a value`);
	return value;
}

function requiredOption(name, envName) {
	const value = option(name, process.env[envName]);
	if (!value) fail(`${name} or ${envName} is required`);
	return value;
}

function walk(directory) {
	if (!existsSync(directory))
		fail(`artifact source directory does not exist: ${directory}`);
	const files = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) files.push(...walk(path));
		else if (entry.isFile()) files.push(path);
	}
	return files;
}

function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function selectExactlyOne(files, role, predicate) {
	const matches = files.filter(predicate);
	if (matches.length !== 1) {
		fail(
			`expected exactly one ${role}, found ${matches.length}: ${matches
				.map((path) => basename(path))
				.join(", ")}`,
		);
	}
	return matches[0];
}

function deliveryFiles(platform, sourceDirectory) {
	const files = walk(sourceDirectory);
	if (platform === "macos") {
		return [
			{
				role: "dmg",
				path: selectExactlyOne(files, "DMG", (path) => path.endsWith(".dmg")),
			},
		];
	}
	if (platform === "windows") {
		return [
			{
				role: "msi",
				path: selectExactlyOne(files, "MSI installer", (path) =>
					path.toLowerCase().endsWith(".msi"),
				),
			},
		];
	}
	if (platform === "android") {
		return [
			{
				role: "apk",
				path: selectExactlyOne(files, "universal APK", (path) =>
					path.toLowerCase().endsWith(".apk"),
				),
			},
			{
				role: "aab",
				path: selectExactlyOne(files, "Android App Bundle", (path) =>
					path.toLowerCase().endsWith(".aab"),
				),
			},
		];
	}
	fail(`unsupported platform: ${platform}`);
}

function stagedFileName({ platform, role, version, shortSha }) {
	const prefix = `RimeCut-${version}-${shortSha}`;
	if (platform === "macos" && role === "dmg") return `${prefix}.dmg`;
	if (platform === "windows" && role === "msi") return `${prefix}.msi`;
	if (platform === "android" && role === "apk") return `${prefix}.apk`;
	if (platform === "android" && role === "aab") return `${prefix}.aab`;
	fail(`unsupported delivery role: ${platform}/${role}`);
}

function stage() {
	const platform = requiredOption("--platform", "CI_ARTIFACT_PLATFORM");
	const sourceDirectory = resolve(
		requiredOption("--source", "CI_ARTIFACT_SOURCE"),
	);
	const outputDirectory = resolve(
		requiredOption("--output", "CI_ARTIFACT_OUTPUT"),
	);
	const commit = requiredOption("--commit", "CI_COMMIT_SHA");
	const pipelineId = requiredOption("--pipeline", "CI_PIPELINE_ID");
	const version = requiredOption("--version", "CI_COMMIT_TAG").replace(
		/^v/,
		"",
	);
	if (!/^[0-9a-f]{40}$/i.test(commit)) fail(`invalid commit SHA: ${commit}`);
	if (!/^\d+$/.test(pipelineId)) fail(`invalid pipeline id: ${pipelineId}`);

	rmSync(outputDirectory, { recursive: true, force: true });
	mkdirSync(outputDirectory, { recursive: true });
	const shortSha = commit.slice(0, 12);
	const manifestFiles = deliveryFiles(platform, sourceDirectory).map(
		({ role, path }) => {
			const name = stagedFileName({ platform, role, version, shortSha });
			const destination = join(outputDirectory, name);
			copyFileSync(path, destination);
			return {
				role,
				name,
				size: statSync(destination).size,
				sha256: sha256(destination),
			};
		},
	);

	const manifest = {
		schemaVersion: 1,
		project: process.env.CI_PROJECT_PATH ?? "cam_algo_simu_dev/rimecut",
		commit,
		pipelineId: Number(pipelineId),
		platform,
		version,
		files: manifestFiles,
	};
	writeFileSync(
		join(outputDirectory, "artifact-manifest.json"),
		`${JSON.stringify(manifest, null, 2)}\n`,
	);
	writeFileSync(
		join(outputDirectory, "SHA256SUMS"),
		`${manifestFiles.map((file) => `${file.sha256}  ${file.name}`).join("\n")}\n`,
	);
	process.stdout.write(`${outputDirectory}\n`);
}

const RELEASE_EVIDENCE_FILES = [
	"sbom.spdx.json",
	"license-inventory.json",
	"model-inventory.json",
	"patent-review.json",
];

function loadAndValidateManifest() {
	const directory = resolve(
		requiredOption("--directory", "CI_ARTIFACT_DIRECTORY"),
	);
	const expectedPlatform = requiredOption("--platform", "CI_ARTIFACT_PLATFORM");
	const expectedCommit = requiredOption("--commit", "CI_COMMIT_SHA");
	const expectedPipeline = requiredOption("--pipeline", "CI_PIPELINE_ID");
	const manifestPath = join(directory, "artifact-manifest.json");
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

	if (manifest.schemaVersion !== 1)
		fail("unsupported artifact manifest schema");
	if (manifest.platform !== expectedPlatform) {
		fail(
			`artifact platform mismatch: ${manifest.platform} != ${expectedPlatform}`,
		);
	}
	if (manifest.commit !== expectedCommit) {
		fail(`artifact commit mismatch: ${manifest.commit} != ${expectedCommit}`);
	}
	if (String(manifest.pipelineId) !== String(expectedPipeline)) {
		fail(
			`artifact pipeline mismatch: ${manifest.pipelineId} != ${expectedPipeline}`,
		);
	}
	if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
		fail("artifact manifest has no files");
	}
	const expectedRolesByPlatform = {
		android: ["aab", "apk"],
		macos: ["dmg"],
		windows: ["msi"],
	};
	const expectedRoles = expectedRolesByPlatform[expectedPlatform];
	if (!expectedRoles) fail(`unsupported platform: ${expectedPlatform}`);
	const actualRoles = manifest.files.map((file) => file.role).sort();
	if (JSON.stringify(actualRoles) !== JSON.stringify(expectedRoles)) {
		fail(`artifact roles mismatch: ${actualRoles.join(", ")}`);
	}
	for (const file of manifest.files) {
		if (basename(file.name) !== file.name)
			fail(`unsafe artifact file name: ${file.name}`);
		const path = join(directory, file.name);
		if (!existsSync(path)) fail(`artifact file is missing: ${file.name}`);
		if (statSync(path).size !== file.size)
			fail(`artifact size mismatch: ${file.name}`);
		const actualHash = sha256(path);
		if (actualHash !== file.sha256)
			fail(`artifact SHA-256 mismatch: ${file.name}`);
	}
	const expectedChecksums = `${manifest.files
		.map((file) => `${file.sha256}  ${file.name}`)
		.join("\n")}\n`;
	if (
		readFileSync(join(directory, "SHA256SUMS"), "utf8") !== expectedChecksums
	) {
		fail("SHA256SUMS does not match the artifact manifest");
	}
	const actualNames = readdirSync(directory).sort();
	const expectedNames = [
		"SHA256SUMS",
		"artifact-manifest.json",
		...manifest.files.map((file) => file.name),
	].sort();
	if (JSON.stringify(actualNames) !== JSON.stringify(expectedNames)) {
		fail(`unexpected files in artifact directory: ${actualNames.join(", ")}`);
	}
	return { directory, manifest };
}

function verifyReleaseEvidence() {
	const { manifest } = loadAndValidateManifest();
	const evidenceDirectory = resolve(
		requiredOption("--evidence-directory", "CI_RELEASE_EVIDENCE_DIRECTORY"),
	);
	const documents = {};
	for (const file of RELEASE_EVIDENCE_FILES) {
		const evidencePath = join(evidenceDirectory, file);
		if (!existsSync(evidencePath) || !statSync(evidencePath).isFile()) {
			fail(`required release evidence is missing: ${file}`);
		}
		const contents = readFileSync(evidencePath, "utf8");
		if (!contents.trim()) fail(`required release evidence is empty: ${file}`);
		try {
			const parsed = JSON.parse(contents);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				fail(`required release evidence must be a JSON object: ${file}`);
			}
			documents[file] = parsed;
		} catch (error) {
			if (error?.message?.startsWith("required release evidence")) throw error;
			fail(`required release evidence is invalid JSON: ${file}`);
		}
	}
	validateReleaseEvidenceDocuments(documents, {
		commit: manifest.commit,
		pipelineId: manifest.pipelineId,
	});
	process.stdout.write(`release evidence verified for ${evidenceDirectory}\n`);
}

function verify() {
	const { directory, manifest } = loadAndValidateManifest();
	process.stdout.write(
		`verified ${manifest.platform} artifacts for ${manifest.commit} in ${relative(process.cwd(), directory)}\n`,
	);
}

function printPath() {
	const role = requiredOption("--role", "CI_ARTIFACT_ROLE");
	const { directory, manifest } = loadAndValidateManifest();
	const matches = manifest.files.filter((file) => file.role === role);
	if (matches.length !== 1)
		fail(`expected exactly one artifact with role ${role}`);
	process.stdout.write(`${join(directory, matches[0].name)}\n`);
}

const command = process.argv[2];
try {
	if (command === "stage") stage();
	else if (command === "verify") verify();
	else if (command === "release") verifyReleaseEvidence();
	else if (command === "path") printPath();
	else fail("usage: ci-artifacts.mjs <stage|verify|release|path> [options]");
} catch (error) {
	console.error(
		`ci-artifacts: ${error instanceof Error ? error.message : error}`,
	);
	process.exit(1);
}
