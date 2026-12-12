import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { digest, writeProductEvidence } from "./product-evidence.mjs";
import { verifyContractLanes } from "./verify-contract-lanes.mjs";

const root = resolve(import.meta.dir, "..");
const temporary = [];
afterEach(async () => {
	await Promise.all(
		temporary.splice(0).map((p) => rm(p, { recursive: true, force: true })),
	);
});
// Synthetic comparator inputs only: these fixtures are NOT execution proof.
async function bundle() {
	const outputDirectory = await mkdtemp(join(tmpdir(), "required-lanes-"));
	temporary.push(outputDirectory);
	const manifest = JSON.parse(
		await readFile(join(root, "tests/contracts/required-lanes.v1.json")),
	);
	const cli = join(outputDirectory, manifest.cli.directory);
	await mkdir(cli);
	const run = {
		schemaVersion: 1,
		lane: "cli-rust",
		status: "passed",
		provenance: { commit: "a".repeat(40), pipelineId: "123", jobId: "456" },
		requirementsDigest: digest(
			await readFile(join(root, "tests/contracts/required-lanes.v1.json")),
		),
		fixtures: manifest.cli.fixtures,
		commands: [],
		cases: [],
		artifacts: {},
		binary: "rimecut-cli",
	};
	for (const command of manifest.cli.commands) {
		const build =
			command.id === "serve-process"
				? `${JSON.stringify({ reason: "compiler-artifact", target: { name: "rimecut-cli", kind: ["bin"] }, profile: { test: false }, executable: "/synthetic-target/custom/debug/rimecut-cli" })}\n`
				: "";
		const stdout = `${build}${command.cases.map((name) => `test ${name} ... ok`).join("\n")}\n\ntest result: ok. ${command.cases.length} passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s\n`;
		for (const [suffix, bytes] of [
			["stdout.log", stdout],
			["stderr.log", ""],
		]) {
			const name = `${command.id}.${suffix}`;
			await writeFile(join(cli, name), bytes);
			run.artifacts[name] = digest(bytes);
		}
		run.commands.push({
			id: command.id,
			executable: "cargo",
			args: command.args,
			cwd: ".",
			exitCode: 0,
			signal: null,
			timedOut: false,
			stdout: `${command.id}.stdout.log`,
			stderr: `${command.id}.stderr.log`,
		});
		run.cases.push(...command.cases);
	}
	run.metadataCommand = {
		id: "cargo-metadata",
		executable: "cargo",
		args: ["metadata", "--no-deps", "--format-version", "1"],
		cwd: ".",
		exitCode: 0,
		signal: null,
		timedOut: false,
		stdout: "cargo-metadata.stdout.log",
		stderr: "cargo-metadata.stderr.log",
	};
	for (const [file, bytes] of [
		["cargo-metadata.stdout.log", '{"target_directory":"/synthetic-target"}\n'],
		["cargo-metadata.stderr.log", ""],
	]) {
		await writeFile(join(cli, file), bytes);
		run.artifacts[file] = digest(bytes);
	}
	await writeFile(join(cli, run.binary), "synthetic comparator binary bytes");
	run.artifacts[run.binary] = digest("synthetic comparator binary bytes");
	run.binarySourceExecutable = "/synthetic-target/custom/debug/rimecut-cli";
	run.binarySourceDigest = run.artifacts[run.binary];
	await writeFile(join(cli, "run.json"), JSON.stringify(run));
	const fixture = JSON.parse(
		await readFile(
			join(
				root,
				"packages/api/__tests__/fixtures/cli-serve-parity.golden.json",
			),
		),
	);
	await writeProductEvidence({
		root,
		manifestPath: join(root, manifest.ts.manifest),
		directory: join(outputDirectory, manifest.ts.directory),
		caseId: "cli-edit-journal",
		surface: "ts-session",
		provenance: run.provenance,
		protocolVersions: JSON.parse(
			await readFile(join(root, manifest.ts.manifest), "utf8"),
		).protocolVersions,
		executor: "rust-wasm",
		providers: [],
		finalDocument: JSON.parse(fixture.expected.finalDocumentCanonical),
		steps: fixture.commands.map((request, index) => {
			const before =
				index === 0
					? fixture.document.revision
					: {
							counter: index,
							hash: fixture.expected.revisionHashes[index - 1],
						};
			const after = {
				counter: index + 1,
				hash: fixture.expected.revisionHashes[index],
			};
			return {
				evidenceVersion: 1,
				caseId: "cli-edit-journal",
				stepId: request.commandId,
				surface: "ts-session",
				operation: "edit",
				request,
				response: {
					status: "applied",
					commandId: request.commandId,
					nextRevision: after,
					patch: { ops: [] },
					undoToken: request.commandId,
					document: { ...fixture.document, revision: after },
				},
				outcome: { status: "applied" },
				revisionBefore: before,
				revisionAfter: after,
			};
		}),
	});
	return { outputDirectory, cli, run, manifest };
}
const verify = (b) =>
	verifyContractLanes({
		root,
		outputDirectory: b.outputDirectory,
		expectedCommit: "a".repeat(40),
		expectedPipelineId: "123",
	});
const save = (b) => writeFile(join(b.cli, "run.json"), JSON.stringify(b.run));
for (const lane of ["cli", "ts"])
	test(`rejects missing ${lane} producer`, async () => {
		const b = await bundle();
		await rm(
			lane === "cli" ? b.cli : join(b.outputDirectory, b.manifest.ts.directory),
			{ recursive: true },
		);
		await expect(verify(b)).rejects.toThrow();
	});
for (const [label, mutate] of [
	[
		"bad hash",
		(b) => {
			b.run.artifacts[b.run.binary] = "0".repeat(64);
		},
	],
	[
		"foreign commit",
		(b) => {
			b.run.provenance.commit = "b".repeat(40);
		},
	],
	[
		"foreign pipeline",
		(b) => {
			b.run.provenance.pipelineId = "999";
		},
	],
	[
		"omitted required case",
		(b) => {
			b.run.cases.pop();
		},
	],
	[
		"duplicate case",
		(b) => {
			b.run.cases.push(b.run.cases[0]);
		},
	],
	[
		"failed command with forged passed status",
		(b) => {
			b.run.commands[0].exitCode = 1;
		},
	],
	[
		"skipped producer",
		(b) => {
			b.run.status = "skipped";
		},
	],
	[
		"foreign fixture",
		(b) => {
			b.run.fixtures = {};
		},
	],
	[
		"escaping binary",
		(b) => {
			b.run.binary = "../outside";
		},
	],
	[
		"binary differs from built executable digest",
		(b) => {
			b.run.binarySourceDigest = "0".repeat(64);
		},
	],
	[
		"unrelated source binary",
		(b) => {
			b.run.binarySourceExecutable = "/synthetic-target/debug/rimecut-cli";
		},
	],
	[
		"missing metadata producer",
		(b) => {
			delete b.run.metadataCommand;
		},
	],
	[
		"failed metadata producer",
		(b) => {
			b.run.metadataCommand.exitCode = 1;
		},
	],
])
	test(`rejects ${label}`, async () => {
		const b = await bundle();
		mutate(b);
		await save(b);
		await expect(verify(b)).rejects.toThrow();
	});
for (const mode of ["ignored", "omitted", "duplicate"])
	test(`rejects ${mode} stdout case even with resealed hashes`, async () => {
		const b = await bundle();
		const file = b.run.commands[0].stdout;
		let text = await readFile(join(b.cli, file), "utf8");
		if (mode === "ignored") text = text.replace(" ... ok", " ... ignored");
		if (mode === "omitted") text = text.split("\n").slice(1).join("\n");
		if (mode === "duplicate") text = `${text.split("\n")[0]}\n${text}`;
		await writeFile(join(b.cli, file), text);
		b.run.artifacts[file] = digest(text);
		await save(b);
		await expect(verify(b)).rejects.toThrow();
	});
test("rejects missing Cargo executable artifact with resealed log", async () => {
	const b = await bundle();
	const file = b.run.commands.find(
		(command) => command.id === "serve-process",
	).stdout;
	const text = (await readFile(join(b.cli, file), "utf8"))
		.split("\n")
		.slice(1)
		.join("\n");
	await writeFile(join(b.cli, file), text);
	b.run.artifacts[file] = digest(text);
	await save(b);
	await expect(verify(b)).rejects.toThrow();
});
test("rejects Cargo executable outside metadata target even with resealed records", async () => {
	const b = await bundle();
	const file = b.run.commands.find(
		(command) => command.id === "serve-process",
	).stdout;
	const text = (await readFile(join(b.cli, file), "utf8")).replace(
		"/synthetic-target/custom/debug/rimecut-cli",
		"/old-target/debug/rimecut-cli",
	);
	await writeFile(join(b.cli, file), text);
	b.run.artifacts[file] = digest(text);
	b.run.binarySourceExecutable = "/old-target/debug/rimecut-cli";
	await save(b);
	await expect(verify(b)).rejects.toThrow();
});
test("rejects duplicate Cargo executable artifacts with resealed log", async () => {
	const b = await bundle();
	const file = b.run.commands.find(
		(command) => command.id === "serve-process",
	).stdout;
	const before = await readFile(join(b.cli, file), "utf8");
	const text = `${before.split("\n")[0]}\n${before}`;
	await writeFile(join(b.cli, file), text);
	b.run.artifacts[file] = digest(text);
	await save(b);
	await expect(verify(b)).rejects.toThrow();
});
test("rejects test-harness binary in place of actual CLI executable", async () => {
	const b = await bundle();
	const file = b.run.commands.find(
		(command) => command.id === "serve-process",
	).stdout;
	const text = (await readFile(join(b.cli, file), "utf8")).replace(
		'"test":false',
		'"test":true',
	);
	await writeFile(join(b.cli, file), text);
	b.run.artifacts[file] = digest(text);
	await save(b);
	await expect(verify(b)).rejects.toThrow();
});
