#!/usr/bin/env node

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { loadConfig, verifyAsset, hashFile, probeFile } from "./assets.mjs";
import { validateEvidenceRun } from "./evidence.mjs";
import { collectRunnerIdentity } from "./runner-identity.mjs";
import { sanitizeDriverEnvironment } from "./ci-identity.mjs";
import { runMeasurementProcess } from "./process-runner.mjs";
const scriptUrl = new URL("./runner.mjs", import.meta.url);

export function parseDriverCommand(value) {
	if (typeof value !== "string" || !value.trim()) {
		throw new Error("RIMECUT_PERFORMANCE_DRIVER must be a JSON command array");
	}
	let command;
	try {
		command = JSON.parse(value);
	} catch {
		throw new Error("RIMECUT_PERFORMANCE_DRIVER must be a JSON command array");
	}
	if (
		!Array.isArray(command) ||
		command.length === 0 ||
		command.some((part) => typeof part !== "string" || !part.trim())
	) {
		throw new Error(
			"RIMECUT_PERFORMANCE_DRIVER must be a non-empty JSON array of strings",
		);
	}
	return command;
}

export function parseArgs(values) {
	const args = {};
	for (let index = 0; index < values.length; index += 1) {
		const option = values[index];
		if (!option.startsWith("--"))
			throw new Error(`unknown argument: ${option}`);
		const name = option.slice(2);
		if (!new Set(["normal", "panorama", "output-dir"]).has(name))
			throw new Error(`unknown argument: ${option}`);
		if (args[name])
			throw new Error(`argument supplied more than once: ${option}`);
		const value = values[index + 1];
		if (!value || value.startsWith("--"))
			throw new Error(`missing value for ${option}`);
		args[name] = value;
		index += 1;
	}
	for (const name of ["normal", "panorama", "output-dir"]) {
		if (!args[name]) throw new Error(`--${name} is required`);
	}
	return args;
}

export function buildEvidenceConfig({ config, asset }) {
	const exportCase = config.cases.export[asset.id];
	const durationMs =
		(config.cases.export.sourceRangeSeconds.end -
			config.cases.export.sourceRangeSeconds.start) *
		1_000;
	const [numerator, denominator] = exportCase.frameRate.split("/").map(Number);
	return {
		id: `performance/${asset.id}`,
		digest: createHash("sha256").update(JSON.stringify(config)).digest("hex"),
		asset: { id: asset.id, digest: asset.sha256 },
		previewMedia: { id: asset.id, kind: "source" },
		exportMedia: { id: `${asset.id}-export`, kind: "export" },
		preview: {
			rounds: config.cases.previewRounds,
			warmupMs: config.cases.warmupMs,
			measureMs: config.cases.measureMs,
			windowToleranceMs: 250,
			sourceStartSeconds: 0,
			playbackRate: 1,
			decoderCountingRule: "primary-logical-frame",
		},
		export: {
			frameRate: exportCase.frameRate,
			width: exportCase.width,
			height: exportCase.height,
			durationMs,
			durationToleranceMs: (denominator / numerator) * 1000,
			expectedOutputFrames: Math.ceil(
				(durationMs * numerator) / (1_000 * denominator),
			),
			outputFrameTolerance: 0,
			codec: "h264",
			includeAudio: true,
			audioStreams: 1,
		},
	};
}

export async function preflight({
	args,
	environment = process.env,
	config = loadConfig(),
	identity = collectRunnerIdentity({ designatedRunner: config.runnerClass }),
	verify = verifyAsset,
} = {}) {
	if (!args) throw new Error("performance runner arguments are required");
	const driver = parseDriverCommand(environment.RIMECUT_PERFORMANCE_DRIVER);
	const assets = {};
	for (const name of ["normal", "panorama"]) {
		const asset = config.assets?.[name];
		if (!asset) throw new Error(`performance config is missing asset: ${name}`);
		const path = resolve(args[name]);
		const result = await verify({ asset, path });
		assets[name] = {
			id: asset.id,
			path,
			sha256: asset.sha256,
			sizeBytes: result.sizeBytes,
		};
	}
	return {
		version: 1,
		identity,
		config,
		assets,
		evidenceContracts: Object.fromEntries(
			Object.entries(assets).map(([name, asset]) => [
				name,
				buildEvidenceConfig({ config, asset }),
			]),
		),
		outputDirectory: resolve(args["output-dir"]),
		source: {
			commit: environment.CI_COMMIT_SHA ?? null,
			pipelineId: environment.CI_PIPELINE_ID ?? null,
			jobId: environment.CI_JOB_ID ?? null,
		},
		driver,
	};
}

export async function executeDriver({
	plan,
	now = () => new Date().toISOString(),
	timeoutMs = 30 * 60_000,
	environment = process.env,
} = {}) {
	const id = now().replace(/[:.]/g, "-");
	const planPath = resolve(plan.outputDirectory, `performance-plan-${id}.json`);
	const evidencePath = resolve(
		plan.outputDirectory,
		`performance-evidence-${id}.json`,
	);
	await mkdir(dirname(planPath), { recursive: true });
	await writeFile(
		planPath,
		`${JSON.stringify({ ...plan, driver: undefined }, null, 2)}\n`,
	);
	const [command, ...commandArgs] = plan.driver;
	await runMeasurementProcess({
		command,
		args: [...commandArgs, "--plan", planPath, "--evidence", evidencePath],
		environment: sanitizeDriverEnvironment(environment),
		timeoutMs,
	});
	let run;
	try {
		run = JSON.parse(await readFile(evidencePath, "utf8"));
	} catch (error) {
		throw new Error(
			`performance driver did not produce readable evidence: ${error instanceof Error ? error.message : error}`,
		);
	}
	if (!run || typeof run !== "object" || Array.isArray(run))
		throw new Error(
			"performance driver evidence must be an object keyed by normal and panorama",
		);
	const identityKeys = ["runner", "runnerSystemId", "machineFingerprint"];
	for (const [name, evidenceRun] of Object.entries(run)) {
		for (const key of identityKeys) {
			if (evidenceRun?.identity?.environment?.[key] !== plan.identity[key]) {
				throw new Error(
					`performance driver identity mismatch: ${name}.identity.environment.${key}`,
				);
			}
		}
		if (
			plan.source?.commit &&
			evidenceRun?.identity?.commit !== plan.source.commit
		) {
			throw new Error(`performance driver commit mismatch: ${name}`);
		}
		const exported = evidenceRun.export;
		if (!exported?.outputPath)
			throw new Error(`performance driver omitted outputPath: ${name}`);
		const outputHash = await hashFile(exported.outputPath);
		if (outputHash !== exported.sha256)
			throw new Error(`export SHA-256 mismatch: ${name}`);
		const independentlyProbed = await probeFile(exported.outputPath, {
			countFrames: true,
		});
		const videos = independentlyProbed.streams.filter(
			(stream) => stream.codec_type === "video",
		);
		const audio = independentlyProbed.streams.filter(
			(stream) => stream.codec_type === "audio",
		);
		const contract = plan.evidenceContracts[name].export;
		const video = videos[0];
		if (
			videos.length !== 1 ||
			audio.length !== 1 ||
			video?.codec_name !== "h264" ||
			audio[0]?.codec_name !== "aac" ||
			video.width !== contract.width ||
			video.height !== contract.height ||
			Number(video.nb_read_frames) !== contract.expectedOutputFrames
		) {
			throw new Error(`independent export media contract mismatch: ${name}`);
		}
		const counted = Number(video.nb_read_frames);
		if (
			exported.metrics.outputFrames !== counted ||
			exported.rawEvents.encodedFrames !== counted
		)
			throw new Error(`export frame evidence mismatch: ${name}`);
		await writeFile(
			`${exported.outputPath}.runner-ffprobe.json`,
			`${JSON.stringify(independentlyProbed, null, 2)}\n`,
		);
	}
	const validations = Object.entries(plan.evidenceContracts).map(
		([name, config]) => ({
			name,
			result: validateEvidenceRun({ run: run[name], config }),
		}),
	);
	const invalid = validations.filter(
		({ result }) => result.status !== "passed",
	);
	if (invalid.length > 0)
		throw new Error(
			`performance driver produced invalid evidence: ${invalid.flatMap(({ name, result }) => result.evidence.map((item) => `${name}.${item.field}`)).join(", ")}`,
		);
	return { planPath, evidencePath, validations, status: "baseline-candidate" };
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const plan = await preflight({ args });
	const result = await executeDriver({ plan });
	console.log(
		JSON.stringify(
			{
				status: result.status,
				plan: result.planPath,
				evidence: result.evidencePath,
			},
			null,
			2,
		),
	);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(scriptUrl)) {
	main().catch((error) => {
		console.error(
			`performance runner: ${error instanceof Error ? error.message : error}`,
		);
		process.exitCode = 1;
	});
}
