#!/usr/bin/env node
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const uiRoot = resolve(root, "tests/ui_automation");
const version = "152.0.7977.75";
const chrome = process.env.RIMECUT_CHROME_BINARY;
const driver = process.env.RIMECUT_CHROMEDRIVER_BINARY;
if (!chrome || !driver)
	throw new Error(
		"set RIMECUT_CHROME_BINARY and RIMECUT_CHROMEDRIVER_BINARY to pinned 152.0.7977.75 executables",
	);
const buildId = (
	await readFile(resolve(root, "apps/web/.next/BUILD_ID"), "utf8")
).trim();
const results = resolve(
	process.env.RIMECUT_E2E_RESULTS ?? resolve(root, "e2e-results/web"),
);
await mkdir(resolve(results, "downloads"), { recursive: true });
const startedAt = new Date().toISOString();
const startedMs = performance.now();
const commit =
	process.env.CI_COMMIT_SHA ??
	execFileSync("git", ["rev-parse", "HEAD"], {
		cwd: root,
		encoding: "utf8",
		timeout: 10000,
	}).trim();
const webPort = Number(process.env.RIMECUT_WEB_PORT ?? "3191");
const driverPort = Number(process.env.RIMECUT_WEB_DRIVER_PORT ?? "9517");
for (const port of [webPort, driverPort]) {
	if (!Number.isInteger(port) || port < 1 || port > 65535)
		throw new Error(`invalid port: ${port}`);
}
const driverVersion = spawnSync(driver, ["--version"], {
	encoding: "utf8",
	timeout: 10000,
});
if (
	driverVersion.status !== 0 ||
	driverVersion.stdout.match(/\b\d+\.\d+\.\d+\.\d+\b/)?.[0] !== version
)
	throw new Error(
		`ChromeDriver must be ${version}: ${driverVersion.stdout} ${driverVersion.stderr}`,
	);
// The WebDriver new-session request also enforces this exact browser version.
const requireWeb = createRequire(resolve(root, "apps/web/package.json"));
const requireUi = createRequire(resolve(uiRoot, "package.json"));
const next = requireWeb.resolve("next/dist/bin/next");
const wdio = resolve(dirname(requireUi.resolve("@wdio/cli")), "../bin/wdio.js");
const node = process.env.RIMECUT_E2E_NODE ?? "node";
const env = {
	...process.env,
	NODE_ENV: "production",
	BASE_URL: `http://127.0.0.1:${webPort}`,
	RIMECUT_WEB_DRIVER_PORT: String(driverPort),
	RIMECUT_E2E_PLATFORM: "web",
	RIMECUT_E2E_RESULTS: results,
	RIMECUT_E2E_FIXTURES:
		process.env.RIMECUT_E2E_FIXTURES ?? resolve(uiRoot, "fixtures"),
};
const children = [];
function start(command, args, name, cwd = root) {
	const log = createWriteStream(resolve(results, `${name}.log`));
	const child = spawn(command, args, {
		cwd,
		env,
		stdio: ["ignore", "pipe", "pipe"],
		detached: process.platform !== "win32",
	});
	child.stdout.pipe(log, { end: false });
	child.stderr.pipe(log, { end: false });
	const completion = new Promise((done) => {
		child.once("error", (error) => done({ code: null, error: error.message }));
		child.once("close", (code, signal) => {
			log.end();
			done({ code, signal });
		});
	});
	const entry = { child, completion, name };
	children.push(entry);
	return entry;
}
async function ready(url, service) {
	const deadline = Date.now() + 120000;
	while (Date.now() < deadline) {
		if (service.child.exitCode !== null)
			throw new Error(`${service.name} exited before ready; see ${results}`);
		try {
			const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
			if (response.ok) return;
		} catch {
			/* service not listening yet */
		}
		await delay(250);
	}
	throw new Error(`${service.name} readiness timeout: ${url}; see ${results}`);
}
function stop(entry) {
	if (entry.child.exitCode !== null || !entry.child.pid) return;
	if (process.platform === "win32")
		spawnSync("taskkill", ["/PID", String(entry.child.pid), "/T", "/F"], {
			stdio: "ignore",
			timeout: 10000,
		});
	else {
		try {
			process.kill(-entry.child.pid, "SIGKILL");
		} catch (error) {
			if (error.code !== "ESRCH") throw error;
		}
	}
}
try {
	const server = start(
		node,
		[next, "start", "--hostname", "127.0.0.1", "--port", String(webPort)],
		"next",
		resolve(root, "apps/web"),
	);
	const webdriver = start(
		driver,
		[
			`--port=${driverPort}`,
			"--allowed-ips=127.0.0.1",
			"--verbose",
			`--log-path=${resolve(results, "chromedriver-verbose.log")}`,
		],
		"chromedriver",
	);
	await Promise.all([
		ready(`${env.BASE_URL}/projects`, server),
		ready(`http://127.0.0.1:${driverPort}/status`, webdriver),
	]);
	const suite = start(node, [wdio, "run", "wdio.web.conf.ts"], "wdio", uiRoot);
	const timeout = setTimeout(() => stop(suite), 15 * 60 * 1000);
	const result = await suite.completion;
	clearTimeout(timeout);
	await writeFile(
		resolve(results, "run.json"),
		`${JSON.stringify(
			{
				version: 1,
				surface: "web-ui",
				buildId,
				browserVersion: version,
				commit,
				pipelineId: env.CI_PIPELINE_ID ?? "local",
				startedAt,
				durationMs: performance.now() - startedMs,
				jobId: env.CI_JOB_ID ?? "local",
				status: result.code === 0 ? "passed" : "failed",
				result,
			},
			null,
			2,
		)}\n`,
	);
	if (result.code !== 0) {
		const diagnostics = await readFile(resolve(results, "wdio.log"), "utf8");
		console.error(diagnostics.split(/\r?\n/).slice(-100).join("\n"));
		throw new Error(
			`Web core E2E failed: ${JSON.stringify(result)}; inspect ${results}/wdio.log`,
		);
	}
	console.log(`Web core E2E passed; evidence: ${results}`);
} finally {
	for (const child of children.reverse()) stop(child);
}
