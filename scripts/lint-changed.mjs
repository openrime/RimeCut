#!/usr/bin/env bun
import { existsSync } from "node:fs";

import { spawnSync } from "node:child_process";

const ZERO_SHA = /^0{40}$/;
const BIOME_FILE =
	/\.(?:[cm]?[jt]sx?|jsonc?|css|graphql|gql|html|vue|svelte|astro)$/i;

function runGit(args, cwd = process.cwd()) {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
	});
	if (result.error) throw result.error;
	if (result.status !== 0) {
		throw new Error(
			`git ${args.join(" ")} failed: ${result.stderr.trim() || `exit ${result.status}`}`,
		);
	}
	return result.stdout;
}

export function isZeroSha(value) {
	return typeof value === "string" && ZERO_SHA.test(value);
}

export function selectDiffBase({ env = process.env, commitExists }) {
	if (
		env.GITHUB_ACTIONS === "true" &&
		commitExists("HEAD") &&
		!commitExists("HEAD^")
	)
		return null;
	const candidates = [
		isZeroSha(env.BIOME_BASE_REF) ? undefined : env.BIOME_BASE_REF,
		env.CI_MERGE_REQUEST_DIFF_BASE_SHA,
		isZeroSha(env.CI_COMMIT_BEFORE_SHA) ? undefined : env.CI_COMMIT_BEFORE_SHA,
	];

	if (env.GITLAB_CI === "true" || env.CI === "true" || env.CI_COMMIT_TAG) {
		candidates.push("HEAD^");
	}
	candidates.push("origin/main", "origin/master", "HEAD^");

	for (const candidate of candidates) {
		if (candidate && commitExists(candidate)) return candidate;
	}
	// A history-free import has no parent or diff base. Check its full tree.
	if (env.GITHUB_ACTIONS === "true" && commitExists("HEAD")) return null;
	throw new Error("unable to find a valid commit for incremental linting");
}

export function parseNullDelimited(output) {
	return output.split("\0").filter(Boolean);
}

export function collectChangedFiles({ base, git = runGit }) {
	if (base === null) {
		return [...new Set(parseNullDelimited(git(["ls-files", "-z"])))].sort();
	}
	const outputs = [
		git(["diff", "--name-only", "-z", "--diff-filter=ACMR", `${base}...HEAD`]),
		git(["diff", "--name-only", "-z", "--diff-filter=ACMR"]),
		git(["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"]),
		// Untracked files are invisible to every `git diff` invocation, so a
		// brand-new source file escaped the local gate until CI (where it is
		// committed) flagged its formatting. Include them explicitly.
		git(["ls-files", "--others", "--exclude-standard", "-z"]),
	];
	return [...new Set(outputs.flatMap(parseNullDelimited))].sort();
}

export function selectBiomeFiles(files) {
	return files.filter((file) => BIOME_FILE.test(file) && existsSync(file));
}

function commitExists(reference) {
	const result = spawnSync("git", ["cat-file", "-e", `${reference}^{commit}`], {
		stdio: "ignore",
	});
	return !result.error && result.status === 0;
}

export function runBiome(
	files,
	{ spawn = spawnSync, maxArgumentBytes = 12_000 } = {},
) {
	if (files.length === 0) {
		console.log("No tracked files changed; skipping Biome.");
		return;
	}
	if (!Number.isSafeInteger(maxArgumentBytes) || maxArgumentBytes <= 0)
		throw new Error("maxArgumentBytes must be a positive safe integer");
	const prefix = [
		process.execPath,
		"x",
		"biome",
		"check",
		"--files-ignore-unknown=true",
	];
	const bytes = (argument) => Buffer.byteLength(argument, "utf8") + 1;
	const prefixBytes = prefix.reduce(
		(total, argument) => total + bytes(argument),
		0,
	);
	const batches = [];
	let batch = [];
	let batchBytes = prefixBytes;
	for (const file of files) {
		const fileBytes = bytes(file);
		if (prefixBytes + fileBytes > maxArgumentBytes)
			throw new Error("Biome path exceeds the argument budget");
		if (batch.length > 0 && batchBytes + fileBytes > maxArgumentBytes) {
			batches.push(batch);
			batch = [];
			batchBytes = prefixBytes;
		}
		batch.push(file);
		batchBytes += fileBytes;
	}
	if (batch.length > 0) batches.push(batch);
	for (const filesInBatch of batches) {
		const result = spawn(
			process.execPath,
			[...prefix.slice(1), ...filesInBatch],
			{ stdio: "inherit" },
		);
		if (result.error) throw result.error;
		if (result.status !== 0) throw new Error("Biome exited unsuccessfully");
	}
}

export function main() {
	const base = selectDiffBase({ commitExists });
	const files = collectChangedFiles({ base });
	const biomeFiles = selectBiomeFiles(files);
	console.log(
		`Running Biome on ${biomeFiles.length} of ${files.length} tracked file(s) changed since ${base}.`,
	);
	runBiome(biomeFiles);
}

if (import.meta.main) main();
