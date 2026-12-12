import { spawn } from "node:child_process";
import {
	open,
	mkdir,
	readFile,
	writeFile,
	rm,
	realpath,
} from "node:fs/promises";
import { resolve, relative, isAbsolute, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { digest } from "./product-evidence.mjs";
import {
	repositoryRoot,
	provenance,
	parseCargoTests,
	cargoCliExecutable,
} from "./verify-contract-lanes.mjs";

// No shell, no PATH lookup for the tested CLI: Cargo integration tests use
// CARGO_BIN_EXE_rimecut-cli, and the retained executable comes from Cargo's target.
async function command({ root, directory, id, executable, args, timeoutMs }) {
	const stdout = `${id}.stdout.log`;
	const stderr = `${id}.stderr.log`;
	const out = await open(resolve(directory, stdout), "w");
	const err = await open(resolve(directory, stderr), "w");
	const result = {
		id,
		executable,
		args,
		cwd: ".",
		exitCode: null,
		signal: null,
		timedOut: false,
		stdout,
		stderr,
	};
	try {
		await new Promise((done) => {
			let settled = false;
			let forceTimer;
			const child = spawn(executable, args, {
				cwd: root,
				shell: false,
				detached: process.platform !== "win32",
				stdio: ["ignore", out.fd, err.fd],
				env: { ...process.env, CARGO_TERM_COLOR: "never" },
			});
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				clearTimeout(forceTimer);
				done();
			};
			const timer = setTimeout(() => {
				result.timedOut = true;
				if (process.platform === "win32") {
					const killer = spawn(
						"taskkill",
						["/PID", String(child.pid), "/T", "/F"],
						{ shell: false, stdio: "ignore" },
					);
					killer.on("error", () => child.kill());
				} else {
					try {
						process.kill(-child.pid, "SIGKILL");
					} catch {
						child.kill("SIGKILL");
					}
				}
				// Even a malfunctioning OS process reaper cannot hang evidence production.
				forceTimer = setTimeout(() => {
					child.kill("SIGKILL");
					child.unref();
					finish();
				}, 5000);
			}, timeoutMs);
			child.once("error", (error) => {
				result.error = error.message;
				finish();
			});
			child.once("exit", (code, signal) => {
				result.exitCode = code;
				result.signal = signal;
				finish();
			});
		});
	} finally {
		await out.close();
		await err.close();
	}
	return result;
}
export async function runCliContracts({
	root = repositoryRoot,
	outputDirectory = resolve(root, "ci-results"),
	timeoutMs = 600000,
} = {}) {
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
		throw new Error("timeoutMs must be a positive integer");
	const directory = resolve(outputDirectory, "cli-process");
	await rm(directory, { recursive: true, force: true });
	await mkdir(directory, { recursive: true });
	const run = {
		schemaVersion: 1,
		lane: "cli-rust",
		status: "failed",
		provenance: {},
		requirementsDigest: "",
		fixtures: {},
		commands: [],
		cases: [],
		artifacts: {},
	};
	try {
		run.provenance = provenance(root);
		const bytes = await readFile(
			resolve(root, "tests/contracts/required-lanes.v1.json"),
		);
		const manifest = JSON.parse(bytes);
		run.requirementsDigest = digest(bytes);
		if (manifest.version !== 1)
			throw new Error("unsupported requirements version");
		for (const [path, expected] of Object.entries(manifest.cli.fixtures)) {
			const actual = digest(await readFile(resolve(root, path)));
			run.fixtures[path] = actual;
			if (actual !== expected)
				throw new Error(`fixture digest mismatch: ${path}`);
		}
		for (const requirement of manifest.cli.commands) {
			const result = await command({
				root,
				directory,
				id: requirement.id,
				executable: "cargo",
				args: requirement.args,
				timeoutMs,
			});
			run.commands.push(result);
			if (
				result.exitCode !== 0 ||
				result.signal !== null ||
				result.timedOut ||
				result.error
			)
				throw new Error(`producer failed: ${requirement.id}`);
			run.cases.push(
				...parseCargoTests(
					await readFile(resolve(directory, result.stdout), "utf8"),
					requirement.cases,
				),
			);
		}
		const metadata = await command({
			root,
			directory,
			id: "cargo-metadata",
			executable: "cargo",
			args: ["metadata", "--no-deps", "--format-version", "1"],
			timeoutMs: Math.min(timeoutMs, 60000),
		});
		run.metadataCommand = metadata;
		if (
			metadata.exitCode !== 0 ||
			metadata.signal !== null ||
			metadata.timedOut ||
			metadata.error
		)
			throw new Error("cargo metadata failed");
		const target = JSON.parse(
			await readFile(resolve(directory, metadata.stdout), "utf8"),
		).target_directory;
		if (typeof target !== "string" || !target)
			throw new Error("cargo metadata missing target_directory");
		const executable = cargoCliExecutable(
			await readFile(resolve(directory, "serve-process.stdout.log"), "utf8"),
			target,
		);
		const actual = await realpath(executable);
		const base = await realpath(target);
		const rel = relative(base, actual);
		if (isAbsolute(rel) || rel.startsWith(".."))
			throw new Error("Cargo CLI binary escapes target_directory");
		const binaryBytes = await readFile(actual);
		run.binary = basename(executable);
		run.binarySourceExecutable = executable;
		run.binarySourceDigest = digest(binaryBytes);
		await writeFile(resolve(directory, run.binary), binaryBytes, {
			mode: 0o755,
		});
		run.status = "passed";
	} catch (error) {
		run.error = error.message;
	} finally {
		for (const item of [
			...run.commands,
			...(run.metadataCommand ? [run.metadataCommand] : []),
		]) {
			for (const name of [item.stdout, item.stderr])
				run.artifacts[name] = digest(await readFile(resolve(directory, name)));
		}
		if (run.binary) {
			try {
				run.artifacts[run.binary] = digest(
					await readFile(resolve(directory, run.binary)),
				);
			} catch {
				run.status = "failed";
			}
		}
		await writeFile(
			resolve(directory, "run.json"),
			`${JSON.stringify(run, null, 2)}\n`,
		);
	}
	if (run.status !== "passed")
		throw new Error(run.error ?? "CLI contract producer failed");
	return run;
}
if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	runCliContracts({
		outputDirectory: process.argv[2] ? resolve(process.argv[2]) : undefined,
	})
		.then((run) =>
			console.log(`CLI/Rust contracts: ${run.cases.length} passed`),
		)
		.catch((error) => {
			console.error(error.message);
			process.exitCode = 1;
		});
}
