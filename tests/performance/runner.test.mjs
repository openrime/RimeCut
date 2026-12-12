import assert from "node:assert/strict";
import test from "node:test";

import { loadConfig } from "../../scripts/performance/assets.mjs";
import {
	buildEvidenceConfig,
	parseArgs,
	parseDriverCommand,
	preflight,
} from "../../scripts/performance/runner.mjs";

const config = loadConfig();
const identity = {
	runner: "77",
	runnerSystemId: "runner-system",
	machineFingerprint: "sha256:machine",
};
const args = {
	normal: "C:/fixtures/normal.mp4",
	panorama: "C:/fixtures/panorama.insv",
	"output-dir": "C:/results",
};

function verified({ asset, path }) {
	return Promise.resolve({
		id: asset.id,
		path,
		sizeBytes: asset.sizeBytes,
		sha256: asset.sha256,
		probe: {},
	});
}

test("runner parses only an explicit JSON command without a shell", () => {
	assert.deepEqual(parseDriverCommand('["bun", "driver.mjs"]'), [
		"bun",
		"driver.mjs",
	]);
	for (const value of [undefined, "bun driver.mjs", "[]", '["bun", 1]']) {
		assert.throws(
			() => parseDriverCommand(value),
			/RIMECUT_PERFORMANCE_DRIVER/,
		);
	}
});

test("runner requires both pinned assets and an external output directory", () => {
	assert.deepEqual(
		parseArgs(["--normal", "a", "--panorama", "b", "--output-dir", "out"]),
		{ normal: "a", panorama: "b", "output-dir": "out" },
	);
	assert.throws(() => parseArgs(["--normal", "a"]), /--panorama is required/);
	assert.throws(
		() =>
			parseArgs([
				"--normal",
				"a",
				"--normal",
				"b",
				"--panorama",
				"c",
				"--output-dir",
				"out",
			]),
		/more than once/,
	);
});

test("preflight verifies each pinned fixture and produces per-asset evidence contracts", async () => {
	const calls = [];
	const plan = await preflight({
		args,
		environment: { RIMECUT_PERFORMANCE_DRIVER: '["bun", "real-driver.mjs"]' },
		config,
		identity,
		verify: async (input) => {
			calls.push(input);
			return verified(input);
		},
	});
	assert.deepEqual(plan.driver, ["bun", "real-driver.mjs"]);
	assert.deepEqual(
		calls.map(({ asset }) => asset.id),
		["normal", "panorama"],
	);
	assert.equal(plan.assets.normal.sha256, config.assets.normal.sha256);
	assert.equal(plan.evidenceContracts.normal.export.expectedOutputFrames, 420);
	assert.equal(
		plan.evidenceContracts.panorama.export.expectedOutputFrames,
		210,
	);
	assert.equal(
		plan.evidenceContracts.normal.asset.digest,
		config.assets.normal.sha256,
	);
	assert.equal(plan.identity, identity);
});

test("preflight blocks before any asset work when no real driver is configured", async () => {
	let called = false;
	await assert.rejects(
		preflight({
			args,
			environment: {},
			config,
			identity,
			verify: async () => {
				called = true;
			},
		}),
		/RIMECUT_PERFORMANCE_DRIVER/,
	);
	assert.equal(called, false);
});

test("evidence contracts are config-identified and preserve each export shape", () => {
	const normal = buildEvidenceConfig({ config, asset: config.assets.normal });
	const panorama = buildEvidenceConfig({
		config,
		asset: config.assets.panorama,
	});
	assert.match(normal.digest, /^[a-f0-9]{64}$/);
	assert.notEqual(normal.id, panorama.id);
	assert.equal(normal.export.outputFrameTolerance, 0);
	assert.equal(panorama.export.durationToleranceMs, (1001 / 30000) * 1000);
	assert.equal(normal.preview.measureMs, 5000);
	assert.equal(normal.preview.warmupMs, 2000);
	assert.equal(normal.preview.rounds, 2);
});
