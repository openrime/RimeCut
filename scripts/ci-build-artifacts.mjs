#!/usr/bin/env node

import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const buildArtifactDefinitions = {
	"core-wasm": ["rust/wasm/pkg"],
	"public-plugins": [
		"packages/api/dist",
		"packages/plugin-gyro-stabilizer/dist",
		"packages/gyro-engine-wasm/wasm/pkg",
		"packages/plugin-panorama/dist",
		"packages/plugin-panorama/wasm/pkg",
		"packages/plugin-tracking/dist",
		"packages/plugin-tracking/wasm/pkg",
		"packages/tracking-contract/dist",
		"packages/inference-contract/dist",
		"packages/provider-tracking-yolov8n/dist",
	],
};

function fail(message) {
	throw new Error(message);
}

function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function portablePath(path) {
	return path.split(sep).join("/");
}

function walk(root, directory) {
	if (!existsSync(directory)) {
		fail(
			`build artifact directory does not exist: ${relative(root, directory)}`,
		);
	}
	const files = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) files.push(...walk(root, path));
		else if (entry.isFile()) {
			files.push({
				path: portablePath(relative(root, path)),
				size: statSync(path).size,
				sha256: sha256(path),
			});
		} else {
			fail(`unsupported build artifact entry: ${relative(root, path)}`);
		}
	}
	return files;
}

function definition(kind) {
	const directories = buildArtifactDefinitions[kind];
	if (!directories) fail(`unsupported build artifact kind: ${kind}`);
	return directories;
}

function validateIdentity(commit, pipelineId) {
	if (!/^[0-9a-f]{40}$/i.test(commit)) fail(`invalid commit SHA: ${commit}`);
	if (!/^\d+$/.test(String(pipelineId))) {
		fail(`invalid pipeline id: ${pipelineId}`);
	}
}

function manifestPath(root, kind) {
	return join(root, "ci-results", "build-artifacts", `${kind}.json`);
}

function collectFiles(root, kind) {
	const files = definition(kind)
		.flatMap((directory) => walk(root, join(root, directory)))
		.sort((left, right) => left.path.localeCompare(right.path));
	if (files.length === 0) fail(`build artifact ${kind} contains no files`);
	return files;
}

export function writeBuildArtifactManifest({
	kind,
	root = repositoryRoot,
	commit,
	pipelineId,
	jobId = null,
	project = "cam_algo_simu_dev/rimecut",
}) {
	validateIdentity(commit, pipelineId);
	const manifest = {
		schemaVersion: 1,
		kind,
		project,
		commit,
		pipelineId: Number(pipelineId),
		jobId: jobId === null ? null : Number(jobId),
		files: collectFiles(root, kind),
	};
	const output = manifestPath(root, kind);
	mkdirSync(dirname(output), { recursive: true });
	writeFileSync(output, `${JSON.stringify(manifest, null, 2)}\n`);
	return { manifest, path: output };
}

export function verifyBuildArtifactManifest({
	kind,
	root = repositoryRoot,
	commit,
	pipelineId,
}) {
	validateIdentity(commit, pipelineId);
	const path = manifestPath(root, kind);
	if (!existsSync(path)) fail(`build artifact manifest is missing: ${path}`);
	const manifest = JSON.parse(readFileSync(path, "utf8"));
	if (manifest.schemaVersion !== 1) fail("unsupported build artifact schema");
	if (manifest.kind !== kind) {
		fail(`build artifact kind mismatch: ${manifest.kind} != ${kind}`);
	}
	if (manifest.commit !== commit) {
		fail(`build artifact commit mismatch: ${manifest.commit} != ${commit}`);
	}
	if (String(manifest.pipelineId) !== String(pipelineId)) {
		fail(
			`build artifact pipeline mismatch: ${manifest.pipelineId} != ${pipelineId}`,
		);
	}
	const actualFiles = collectFiles(root, kind);
	if (JSON.stringify(manifest.files) !== JSON.stringify(actualFiles)) {
		fail(`build artifact file set or checksum mismatch: ${kind}`);
	}
	return manifest;
}

function requiredEnvironment(name) {
	const value = process.env[name];
	if (!value) fail(`${name} is required`);
	return value;
}

function main() {
	const command = process.argv[2];
	const kind = process.argv[3];
	if (!kind) fail("artifact kind is required");
	const options = {
		kind,
		commit: requiredEnvironment("CI_COMMIT_SHA"),
		pipelineId: requiredEnvironment("CI_PIPELINE_ID"),
	};
	if (command === "write") {
		const { manifest, path } = writeBuildArtifactManifest({
			...options,
			jobId: process.env.CI_JOB_ID ?? null,
			project: process.env.CI_PROJECT_PATH ?? "cam_algo_simu_dev/rimecut",
		});
		process.stdout.write(
			`recorded ${manifest.kind} artifact (${manifest.files.length} files) at ${relative(repositoryRoot, path)}\n`,
		);
		return;
	}
	if (command === "verify") {
		const manifest = verifyBuildArtifactManifest(options);
		process.stdout.write(
			`verified ${manifest.kind} artifact for ${manifest.commit} from pipeline ${manifest.pipelineId}\n`,
		);
		return;
	}
	fail(
		"usage: ci-build-artifacts.mjs <write|verify> <core-wasm|public-plugins>",
	);
}

if (import.meta.main) {
	try {
		main();
	} catch (error) {
		console.error(
			`ci-build-artifacts: ${error instanceof Error ? error.message : error}`,
		);
		process.exit(1);
	}
}
