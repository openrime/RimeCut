#!/usr/bin/env node

import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig, resolveAssetUrl, verifyAsset } from "./assets.mjs";
import {
	baselineFilename,
	persistBaseline,
	compareRunFile,
} from "./baseline.mjs";
import { preflight, executeDriver } from "./runner.mjs";
import { prepareChrome, verifyBrowserArchive } from "./prepare-chrome.mjs";
import { resolveSystemIdFromJob } from "./ci-identity.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const requireTauri = createRequire(resolve(root, "apps/tauri/package.json"));

export async function provisionAsset(
	asset,
	cache,
	{
		environment = process.env,
		fetchImpl = fetch,
		verify = verifyAsset,
		createTemporaryName = () =>
			`${asset.file}.${process.pid}.${randomUUID()}.download`,
	} = {},
) {
	const destination = resolve(cache, asset.file);
	try {
		await verify({ asset, path: destination });
		return destination;
	} catch {
		// Cached bytes are never trusted without the pinned digest and stream contract.
	}
	const token = environment.CI_JOB_TOKEN;
	if (!token)
		throw new Error("CI_JOB_TOKEN is required to provision registry assets");
	await mkdir(cache, { recursive: true });
	const temporary = resolve(cache, createTemporaryName());
	try {
		const response = await fetchImpl(
			asset.url ?? resolveAssetUrl(asset, { environment }),
			{
				headers: { "JOB-TOKEN": token },
				redirect: "error",
				signal: AbortSignal.timeout(600_000),
			},
		);
		if (!response.ok || !response.body)
			throw new Error(`fixture ${asset.id}: registry HTTP ${response.status}`);
		await pipeline(
			Readable.fromWeb(response.body),
			createWriteStream(temporary, { flags: "wx" }),
		);
		await verify({ asset, path: temporary });
		await rename(temporary, destination);
		return destination;
	} finally {
		await unlink(temporary).catch((error) => {
			if (error.code !== "ENOENT") throw error;
		});
	}
}

async function resolveSystemId() {
	process.env.CI_RUNNER_SYSTEM_ID = await resolveSystemIdFromJob();
}

export async function closePerformanceServer(server) {
	if (!server.listening) return;
	server.closeAllConnections?.();
	await new Promise((done, reject) =>
		server.close((error) => {
			if (error && error.code !== "ERR_SERVER_NOT_RUNNING") reject(error);
			else done();
		}),
	);
}

export function chromeDriverPortForJob({ jobId }) {
	const numericJobId = Number(jobId);
	if (!Number.isSafeInteger(numericJobId) || numericJobId < 0)
		throw new Error("CI_JOB_ID must be a non-negative integer");
	return 20_000 + (numericJobId % 20_000);
}

async function main() {
	if (
		process.platform !== "win32" ||
		!process.env.CI_JOB_ID ||
		!process.env.CI_COMMIT_SHA
	) {
		throw new Error(
			"official baseline collection requires a GitLab Windows Runner job",
		);
	}
	await resolveSystemId();
	const config = loadConfig();
	const mode = process.env.RIMECUT_PERFORMANCE_MODE ?? "check";
	if (mode !== "check" && mode !== "calibrate")
		throw new Error("RIMECUT_PERFORMANCE_MODE must be check or calibrate");
	const results = resolve(root, "performance-results", process.env.CI_JOB_ID);
	await mkdir(results, { recursive: true });
	const cache = resolve(
		process.env.LOCALAPPDATA,
		"rimecut-performance-fixtures",
		config.package.version,
	);
	const args = { "output-dir": results };
	for (const name of ["normal", "panorama"])
		args[name] = await provisionAsset(config.assets[name], cache);
	const browserCache = process.env.RIMECUT_PERFORMANCE_ASSET_DIR ?? cache;
	for (const asset of Object.values(config.browser.archives)) {
		await provisionAsset(asset, browserCache, { verify: verifyBrowserArchive });
	}
	const chrome = await prepareChrome({
		assetDirectory: browserCache,
		version: config.browser.version,
	});
	console.log(`performance: using local Chrome ${chrome.chromeVersion}`);
	console.log(
		`performance: using local ChromeDriver ${chrome.chromedriverVersion}`,
	);
	const environment = {
		...process.env,
		RIMECUT_CHROME_BINARY: chrome.chromeBinary,
		RIMECUT_CHROMEDRIVER: chrome.chromedriver,
		RIMECUT_CHROMEDRIVER_PORT: String(
			chromeDriverPortForJob({ jobId: process.env.CI_JOB_ID }),
		),
		RIMECUT_PERFORMANCE_BASE_URL: "http://127.0.0.1:5186",
		RIMECUT_PERFORMANCE_DRIVER: JSON.stringify([
			process.execPath,
			resolve(root, "scripts/performance/browser-driver.mjs"),
		]),
	};
	const plan = await preflight({ args, environment });
	await writeFile(
		resolve(results, "preflight-plan.json"),
		`${JSON.stringify({ ...plan, driver: undefined }, null, 2)}\n`,
	);

	const { build, preview } = await import(
		pathToFileURL(requireTauri.resolve("vite")).href
	);
	const viteConfig = resolve(root, "tests/performance/perf-vite.config.ts");
	await build({ configFile: viteConfig });
	const server = await preview({
		configFile: viteConfig,
		preview: { host: "127.0.0.1", port: 5186, strictPort: true },
	});
	console.log("performance: Web host ready at http://127.0.0.1:5186");
	try {
		const samples = { normal: [], panorama: [] };
		for (
			let attempt = 0;
			attempt < (mode === "calibrate" ? 3 : 1);
			attempt += 1
		) {
			console.log(`performance: starting ${mode} sample ${attempt + 1}`);
			const result = await executeDriver({ plan, environment });
			const evidence = JSON.parse(await readFile(result.evidencePath, "utf8"));
			for (const name of ["normal", "panorama"])
				samples[name].push(evidence[name]);
		}
		const summary = {
			schemaVersion: 1,
			status: mode === "calibrate" ? "calibrated" : "passed",
			commit: process.env.CI_COMMIT_SHA,
			pipeline: process.env.CI_PIPELINE_ID,
			job: process.env.CI_JOB_ID,
			cases: {},
		};
		for (const name of ["normal", "panorama"]) {
			const filename = baselineFilename({
				caseId: name,
				identity: samples[name][0].identity.environment,
			});
			if (mode === "calibrate") {
				const calibrated = await persistBaseline({
					runs: samples[name],
					config: plan.evidenceContracts[name],
					outputPath: resolve(results, filename),
					source: {
						commit: process.env.CI_COMMIT_SHA,
						job: process.env.CI_JOB_ID,
						pipeline: process.env.CI_PIPELINE_ID,
					},
				});
				summary.cases[name] = {
					path: filename,
					identity: calibrated.baseline.identity,
					preview: calibrated.baseline.previewRounds,
					export: calibrated.baseline.export,
				};
			} else {
				const baselinePath = resolve(
					root,
					"tests/performance/baselines",
					filename,
				);
				const comparison = await compareRunFile({
					baselinePath,
					run: samples[name][0],
					config: plan.evidenceContracts[name],
				});
				summary.cases[name] = { path: filename, comparison };
				if (comparison.status !== "passed") summary.status = comparison.status;
			}
		}
		await writeFile(
			resolve(results, "baseline-summary.json"),
			`${JSON.stringify(summary, null, 2)}\n`,
		);
		console.log(JSON.stringify(summary, null, 2));
		if (summary.status !== "passed" && summary.status !== "calibrated")
			throw new Error(`performance comparison ${summary.status}`);
	} finally {
		await closePerformanceServer(server.httpServer);
	}
}

if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	main().catch(async (error) => {
		const results = resolve(
			root,
			"performance-results",
			process.env.CI_JOB_ID ?? "invalid-environment",
		);
		await mkdir(results, { recursive: true });
		await writeFile(
			resolve(results, "failure.json"),
			`${JSON.stringify({ status: "invalid", commit: process.env.CI_COMMIT_SHA ?? null, jobId: process.env.CI_JOB_ID ?? null, message: error.message, stack: error.stack }, null, 2)}\n`,
		);
		console.error(`performance CI: ${error.message}`);
		process.exitCode = 1;
	});
}
