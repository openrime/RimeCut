import { execFileSync } from "node:child_process";
import { readFile, realpath, lstat } from "node:fs/promises";
import { dirname, resolve, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import {
	canonicalJson,
	digest,
	verifyProductEvidence,
} from "./product-evidence.mjs";

export const repositoryRoot = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"..",
);
const fail = (message) => {
	throw new Error(`required contract lanes: ${message}`);
};
const equal = (expected, actual, label) => {
	if (canonicalJson(expected) !== canonicalJson(actual))
		fail(`${label} mismatch`);
};
export function provenance(root = repositoryRoot) {
	return {
		commit:
			process.env.CI_COMMIT_SHA ??
			execFileSync("git", ["rev-parse", "HEAD"], {
				cwd: root,
				encoding: "utf8",
				timeout: 10000,
			}).trim(),
		pipelineId: process.env.CI_PIPELINE_ID ?? "local",
		jobId: process.env.CI_JOB_ID ?? "local",
	};
}
export async function containedArtifact(directory, name) {
	if (
		typeof name !== "string" ||
		!name ||
		name.includes("\\") ||
		isAbsolute(name) ||
		/^[A-Za-z]:/.test(name) ||
		name.split("/").some((p) => !p || p === "." || p === "..")
	)
		fail("unsafe artifact path");
	const base = await realpath(directory);
	let current = base;
	for (const part of name.split("/")) {
		current = resolve(current, part);
		if ((await lstat(current)).isSymbolicLink()) fail("symbolic artifact");
	}
	const target = await realpath(current);
	const rel = relative(base, target);
	if (
		rel.startsWith("..") ||
		isAbsolute(rel) ||
		!(await lstat(target)).isFile()
	)
		fail("artifact containment");
	return target;
}
export function parseCargoTests(stdout, required) {
	stdout = stdout.replaceAll("\r\n", "\n");
	const matches = [
		...stdout.matchAll(
			/^test ([A-Za-z0-9_:]+) \.\.\. (ok|FAILED|ignored)(?:[^\r\n]*)$/gm,
		),
	];
	const names = matches.map((m) => m[1]);
	if (
		matches.some((m) => m[2] !== "ok") ||
		new Set(names).size !== names.length
	)
		fail("failed, ignored or duplicate cargo cases");
	equal([...required].sort(), [...names].sort(), "cargo required cases");
	const summaries = [
		...stdout.matchAll(
			/^test result: ok\. (\d+) passed; (\d+) failed; (\d+) ignored; (\d+) measured; (\d+) filtered out;[^\r\n]*$/gm,
		),
	];
	if (
		summaries.length !== 1 ||
		Number(summaries[0][1]) !== required.length ||
		summaries[0].slice(2, 6).some((n) => Number(n) !== 0)
	)
		fail("cargo summary missing or nonpassing");
	return names;
}
// Cargo reports the exact executable even with an explicit target triple or
// CARGO_TARGET_DIR. The aggregate runner need not have the producer's filesystem.
export function cargoCliExecutable(stdout, targetDirectory) {
	const artifacts = stdout
		.split(/\r?\n/)
		.filter((line) => line.startsWith("{"))
		.map((line) => JSON.parse(line))
		.filter(
			(message) =>
				message.reason === "compiler-artifact" &&
				message.target?.name === "rimecut-cli" &&
				message.target?.kind?.includes("bin") &&
				message.profile?.test === false &&
				typeof message.executable === "string",
		);
	if (artifacts.length !== 1)
		fail("missing or duplicate Cargo CLI executable artifact");
	const executable = artifacts[0].executable;
	const normalized = (value) =>
		typeof value === "string"
			? value.replaceAll("\\", "/").replace(/\/$/, "")
			: "";
	const base = normalized(targetDirectory);
	const path = normalized(executable);
	if (
		!/^(?:\/|[A-Za-z]:\/)/.test(base) ||
		!path.startsWith(`${base}/`) ||
		path.split("/").some((part) => part === ".." || part === ".") ||
		!["rimecut-cli", "rimecut-cli.exe"].includes(path.split("/").at(-1))
	)
		fail("Cargo CLI executable outside metadata target_directory");
	return executable;
}
async function directoryExists(path) {
	try {
		return (await lstat(path)).isDirectory();
	} catch (error) {
		if (error?.code === "ENOENT") return false;
		throw error;
	}
}

export async function verifyContractLanes({
	root = repositoryRoot,
	outputDirectory = resolve(root, "ci-results"),
	manifestPath = resolve(root, "tests/contracts/required-lanes.v1.json"),
	expectedCommit,
	expectedPipelineId,
} = {}) {
	const expected =
		!expectedCommit || !expectedPipelineId ? provenance(root) : null;
	expectedCommit ??= expected.commit;
	expectedPipelineId ??= expected.pipelineId;
	const bytes = await readFile(manifestPath);
	const manifest = JSON.parse(bytes);
	if (
		manifest.version !== 1 ||
		!manifest.ts ||
		!manifest.cli ||
		!Array.isArray(manifest.cli.commands) ||
		manifest.cli.commands.length < 2 ||
		manifest.cli.commands.some(
			(command) => typeof command.id !== "string" || command.id.length === 0,
		) ||
		new Set(manifest.cli.commands.map((command) => command.id)).size !==
			manifest.cli.commands.length ||
		!manifest.cli.commands.some(
			(command) => command.id === "edit-parity-matrix",
		) ||
		!manifest.cli.commands.some((command) => command.id === "serve-process")
	)
		fail("invalid lane manifest");
	const directory = resolve(outputDirectory, manifest.cli.directory);
	if (!(await directoryExists(directory))) {
		throw new Error(
			`required contract lanes: missing CLI evidence directory: ${manifest.cli.directory}`,
		);
	}
	if ((await lstat(directory)).isSymbolicLink()) fail("symbolic CLI directory");
	const run = JSON.parse(
		await readFile(await containedArtifact(directory, "run.json"), "utf8"),
	);
	if (
		run.schemaVersion !== 1 ||
		run.lane !== "cli-rust" ||
		run.status !== "passed"
	)
		fail("invalid or failed CLI run");
	equal(expectedCommit, run.provenance?.commit, "commit");
	equal(String(expectedPipelineId), run.provenance?.pipelineId, "pipeline");
	if (typeof run.provenance.jobId !== "string" || !run.provenance.jobId)
		fail("missing job provenance");
	equal(digest(bytes), run.requirementsDigest, "requirements digest");
	equal(manifest.cli.fixtures, run.fixtures, "fixture digests");
	for (const [path, hash] of Object.entries(manifest.cli.fixtures))
		equal(
			hash,
			digest(await readFile(await containedArtifact(root, path))),
			`fixture ${path}`,
		);
	if (
		!Array.isArray(run.commands) ||
		run.commands.length !== manifest.cli.commands.length ||
		!Array.isArray(run.cases) ||
		new Set(run.cases).size !== run.cases.length
	)
		fail("missing or duplicate commands/cases");
	const artifacts = new Set();
	const cases = [];
	for (const [index, requirement] of manifest.cli.commands.entries()) {
		const command = run.commands[index];
		equal(requirement.id, command.id, "command id");
		equal("cargo", command.executable, "command executable");
		equal(requirement.args, command.args, "command arguments");
		equal(".", command.cwd, "command cwd");
		if (
			command.exitCode !== 0 ||
			command.signal !== null ||
			command.timedOut !== false
		)
			fail("failed command");
		for (const stream of ["stdout", "stderr"]) {
			equal(`${requirement.id}.${stream}.log`, command[stream], "log name");
			artifacts.add(command[stream]);
		}
		const stdout = await readFile(
			await containedArtifact(directory, command.stdout),
			"utf8",
		);
		cases.push(...parseCargoTests(stdout, requirement.cases));
	}
	equal([...cases].sort(), [...run.cases].sort(), "recorded cases");
	const metadata = run.metadataCommand;
	if (!metadata) fail("missing metadata command");
	equal("cargo-metadata", metadata.id, "metadata id");
	equal("cargo", metadata.executable, "metadata executable");
	equal(
		["metadata", "--no-deps", "--format-version", "1"],
		metadata.args,
		"metadata args",
	);
	equal(".", metadata.cwd, "metadata cwd");
	if (
		metadata.exitCode !== 0 ||
		metadata.signal !== null ||
		metadata.timedOut !== false
	)
		fail("failed metadata command");
	for (const stream of ["stdout", "stderr"]) {
		equal(`cargo-metadata.${stream}.log`, metadata[stream], "metadata log");
		artifacts.add(metadata[stream]);
	}
	if (!["rimecut-cli", "rimecut-cli.exe"].includes(run.binary))
		fail("invalid binary artifact");
	artifacts.add(run.binary);
	equal(
		[...artifacts].sort(),
		Object.keys(run.artifacts ?? {}).sort(),
		"artifact inventory",
	);
	for (const name of artifacts)
		equal(
			run.artifacts[name],
			digest(await readFile(await containedArtifact(directory, name))),
			`artifact hash ${name}`,
		);
	const metadataOutput = JSON.parse(
		await readFile(await containedArtifact(directory, metadata.stdout), "utf8"),
	);
	const serveCommand = run.commands.find(
		(command) => command.id === "serve-process",
	);
	if (!serveCommand) fail("missing real CLI process command");
	const serveOutput = await readFile(
		await containedArtifact(directory, serveCommand.stdout),
		"utf8",
	);
	const executable = cargoCliExecutable(
		serveOutput,
		metadataOutput.target_directory,
	);
	equal(executable, run.binarySourceExecutable, "built executable source");
	equal(
		executable.replaceAll("\\", "/").split("/").at(-1),
		run.binary,
		"built executable name",
	);
	equal(
		run.artifacts[run.binary],
		run.binarySourceDigest,
		"built executable digest",
	);
	const ts = await verifyProductEvidence({
		root,
		manifestPath: resolve(root, manifest.ts.manifest),
		directories: [resolve(outputDirectory, manifest.ts.directory)],
		expectedCommit,
		expectedPipelineId,
	});
	return {
		lanes: ["rust-wasm", "cli-rust"],
		ts,
		cliCases: cases.length,
		scope: manifest.scope,
	};
}
if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	verifyContractLanes({
		outputDirectory: process.argv[2] ? resolve(process.argv[2]) : undefined,
	})
		.then((result) => console.log(JSON.stringify(result)))
		.catch((error) => {
			console.error(error.message);
			process.exitCode = 1;
		});
}
