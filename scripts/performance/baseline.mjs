#!/usr/bin/env node

import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { createBaseline, compareEvidence } from "./evidence.mjs";

async function readJson(path) {
	return JSON.parse(await readFile(path, "utf8"));
}

async function atomicWrite(path, value) {
	const target = resolve(path);
	await mkdir(dirname(target), { recursive: true });
	const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
			flag: "wx",
		});
		await link(temporary, target);
	} catch (error) {
		if (error?.code === "EEXIST")
			throw new Error(`baseline already exists and is immutable: ${target}`);
		throw error;
	} finally {
		await unlink(temporary).catch(() => {});
	}
}

export function baselineFilename({ caseId, identity } = {}) {
	if (typeof caseId !== "string" || !caseId)
		throw new Error("baseline caseId is required");
	if (!identity || typeof identity !== "object" || Array.isArray(identity))
		throw new Error("baseline Runner identity is required");
	const stableIdentity = {
		runner: identity.runner,
		runnerSystemId: identity.runnerSystemId,
		machineFingerprint: identity.machineFingerprint,
	};
	if (
		Object.values(stableIdentity).some(
			(value) => typeof value !== "string" || !value,
		)
	)
		throw new Error("complete Runner and machine identity is required");
	const digest = createHash("sha256")
		.update(JSON.stringify(stableIdentity))
		.digest("hex")
		.slice(0, 16);
	const safeCase = caseId.replace(/[^a-z0-9._-]+/gi, "-");
	return `${safeCase}-baseline-${digest}.json`;
}

export async function persistBaseline({
	runs,
	config,
	outputPath,
	source = {},
} = {}) {
	if (!outputPath) throw new Error("baseline output path is required");
	const target = resolve(outputPath);
	const result = createBaseline({ runs, config });
	if (result.status !== "baseline-candidate") {
		throw new Error(
			`baseline calibration is ${result.status}: ${result.evidence.map((item) => `${item.field}=${item.status}`).join(", ")}`,
		);
	}
	const commit = source.commit ?? result.baseline.identity.commit;
	if (
		typeof commit !== "string" ||
		!commit ||
		commit !== result.baseline.identity.commit
	)
		throw new Error("baseline source commit must match all measured evidence");
	const baselineSource = { ...source, commit };
	const baseline = {
		schemaVersion: 1,
		status: "calibrated",
		createdAt: new Date().toISOString(),
		source: baselineSource,
		config: { id: config.id, digest: config.digest },
		identity: result.baseline.identity,
		previewRounds: result.baseline.previewRounds,
		export: result.baseline.export,
		calibrationEvidence: result.evidence,
		sourceRuns: runs,
	};
	await atomicWrite(target, baseline);
	return { status: "calibrated", path: target, baseline };
}

export async function compareRunFile({
	baselinePath,
	runPath,
	config,
	run,
} = {}) {
	if (!baselinePath || (!runPath && !run))
		throw new Error("baseline and run paths are required");
	const baseline = await readJson(baselinePath);
	if (baseline.schemaVersion !== 1 || baseline.status !== "calibrated") {
		return {
			status: "invalid",
			evidence: [
				{
					field: "baseline.status",
					expected: "calibrated schema version 1",
					actual: baseline.status,
					delta: null,
					status: "invalid",
				},
			],
		};
	}
	return compareEvidence({
		baseline,
		run: run ?? (await readJson(runPath)),
		config,
	});
}

export function caseFromRoot(root, caseId, label = "root") {
	if (
		!root ||
		typeof root !== "object" ||
		Array.isArray(root) ||
		!root[caseId] ||
		typeof root[caseId] !== "object" ||
		Array.isArray(root[caseId])
	)
		throw new Error(`${label} is missing case ${caseId}`);
	return root[caseId];
}

function parseArgs(values) {
	const [command, ...rest] = values;
	const args = {};
	for (let i = 0; i < rest.length; i += 1) {
		if (!rest[i].startsWith("--"))
			throw new Error(`unexpected argument: ${rest[i]}`);
		const key = rest[i].slice(2);
		if (args[key]) throw new Error(`argument repeated: --${key}`);
		if (!rest[i + 1] || rest[i + 1].startsWith("--"))
			throw new Error(`missing value for --${key}`);
		args[key] = rest[i + 1];
		i += 1;
	}
	if (!["create", "compare"].includes(command))
		throw new Error(
			"usage: baseline.mjs create|compare --case normal|panorama ...",
		);
	if (!["normal", "panorama"].includes(args.case))
		throw new Error("--case must be normal or panorama");
	if (!args.config)
		throw new Error(`${command} requires --config <config.json>`);
	if (command === "create" && !args.runs)
		throw new Error("create requires --runs <comma-separated-json-files>");
	if (command === "compare" && (!args.baseline || !args.run))
		throw new Error("compare requires --baseline <json> --run <json>");
	return { command, args };
}

async function main() {
	const { command, args } = parseArgs(process.argv.slice(2));
	const config = caseFromRoot(
		caseFromRoot(
			JSON.parse(await readFile(args.config, "utf8")),
			"evidenceContracts",
			"performance plan",
		),
		args.case,
		"plan.evidenceContracts",
	);
	if (command === "create") {
		const runs = await Promise.all(
			args.runs
				.split(",")
				.map(async (path) =>
					caseFromRoot(await readJson(path), args.case, `evidence ${path}`),
				),
		);
		const first = runs[0];
		const identity = first?.identity?.environment;
		const output =
			args.output ?? baselineFilename({ caseId: args.case, identity });
		const result = await persistBaseline({
			runs,
			config,
			outputPath: output,
			source: { commit: first?.identity?.commit, case: args.case },
		});
		console.log(
			JSON.stringify(
				{ status: result.status, baseline: result.path, case: args.case },
				null,
				2,
			),
		);
		return;
	}
	const runRoot = await readJson(args.run);
	const result = await compareRunFile({
		baselinePath: args.baseline,
		runPath: args.run,
		config,
		run: caseFromRoot(runRoot, args.case, "evidence root"),
	});
	console.log(JSON.stringify({ ...result, case: args.case }, null, 2));
	if (result.status !== "passed") process.exitCode = 1;
}

if (
	process.argv[1] &&
	resolve(process.argv[1]) ===
		fileURLToPath(new URL("./baseline.mjs", import.meta.url))
) {
	main().catch((error) => {
		console.error(
			`performance baseline: ${error instanceof Error ? error.message : error}`,
		);
		process.exitCode = 1;
	});
}
