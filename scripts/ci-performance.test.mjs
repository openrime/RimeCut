import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	appendSccacheStats,
	appendPerformancePhase,
	createPerformanceReport,
	recordPerformancePhase,
	runMeasuredCommand,
} from "./ci-performance.mjs";

test("writes public runner metadata and successful phase timing", async () => {
	const directory = await mkdtemp(join(os.tmpdir(), "rimecut-ci-performance-"));
	const output = join(directory, "report.json");
	createPerformanceReport({
		kind: "portable-lint",
		output,
		environment: {
			CI_JOB_ID: "12",
			CI_RUNNER_ID: "25",
			CI_COMMIT_SHA: "abc",
		},
	});
	await recordPerformancePhase({ output, phase: "lint", run: async () => {} });
	const report = JSON.parse(await readFile(output, "utf8"));
	assert.equal(report.kind, "portable-lint");
	assert.equal(report.job.runnerId, "25");
	assert.equal(report.phases[0].status, "success");
	assert.ok(report.phases[0].durationMs >= 0);
	assert.equal(JSON.stringify(report).includes("PRIVATE-TOKEN"), false);
});

test("records a failed phase before propagating the error", async () => {
	const directory = await mkdtemp(join(os.tmpdir(), "rimecut-ci-performance-"));
	const output = join(directory, "report.json");
	createPerformanceReport({ kind: "failure", output, environment: {} });
	await assert.rejects(
		recordPerformancePhase({
			output,
			phase: "compile",
			run: async () => {
				throw new Error("expected failure");
			},
		}),
		/expected failure/,
	);
	const report = JSON.parse(await readFile(output, "utf8"));
	assert.equal(report.phases[0].status, "failed");
	assert.equal(report.phases[0].error, "expected failure");
});

test("runs commands directly and records their exit status", async () => {
	const directory = await mkdtemp(join(os.tmpdir(), "rimecut-ci-performance-"));
	const output = join(directory, "report.json");
	createPerformanceReport({ kind: "command", output, environment: {} });
	await runMeasuredCommand({
		output,
		phase: "node-version",
		command: process.execPath,
		args: ["--version"],
	});
	const report = JSON.parse(await readFile(output, "utf8"));
	assert.deepEqual(report.phases[0].command, [process.execPath, "--version"]);
	assert.equal(report.phases[0].status, "success");
});

test("appends timing collected by the native job shell", async () => {
	const directory = await mkdtemp(join(os.tmpdir(), "rimecut-ci-performance-"));
	const output = join(directory, "report.json");
	createPerformanceReport({ kind: "shell", output, environment: {} });
	appendPerformancePhase({
		output,
		phase: "packaged-e2e",
		status: "success",
		durationMs: "123.4567",
	});
	const report = JSON.parse(await readFile(output, "utf8"));
	assert.equal(report.phases[0].durationMs, 123.457);
	assert.equal(report.phases[0].status, "success");
});

test("appends structured sccache hit and miss statistics", async () => {
	const directory = await mkdtemp(join(os.tmpdir(), "rimecut-ci-performance-"));
	const output = join(directory, "report.json");
	createPerformanceReport({ kind: "native", output, environment: {} });
	appendSccacheStats({
		output,
		stats: {
			version: "0.17.0",
			cache_size: 1024,
			max_cache_size: 2048,
			stats: {
				compile_requests: 10,
				requests_executed: 8,
				requests_not_cacheable: 2,
				cache_hits: { counts: { Rust: 6 } },
				cache_misses: { counts: { Rust: 2 } },
				cache_errors: { counts: {} },
				cache_read_errors: 0,
				cache_write_errors: 0,
				compile_fails: 0,
			},
		},
	});
	const report = JSON.parse(await readFile(output, "utf8"));
	assert.equal(report.cache.sccache.cacheHits.Rust, 6);
	assert.equal(report.cache.sccache.cacheMisses.Rust, 2);
	assert.equal(report.cache.sccache.requestsNotCacheable, 2);
});
