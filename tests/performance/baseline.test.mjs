import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import {
	persistBaseline,
	compareRunFile,
	baselineFilename,
	caseFromRoot,
} from "../../scripts/performance/baseline.mjs";

const config = {
	id: "normal-v1",
	digest: "cfg-digest",
	previewMedia: { id: "normal", kind: "source" },
	exportMedia: { id: "normal-export", kind: "export" },
	asset: { id: "normal", digest: "asset-sha" },
	export: {
		frameRate: "30000/1001",
		expectedOutputFrames: 210,
		outputFrameTolerance: 2,
		width: 4096,
		height: 3072,
		durationMs: 7000,
		durationToleranceMs: 250,
	},
};

function run({
	fpsScale = 1,
	environment = {
		runner: "21",
		runnerSystemId: "s_one",
		machineFingerprint: "sha256:one",
	},
} = {}) {
	return {
		identity: {
			environment,
			config: { id: config.id, digest: config.digest },
			asset: { id: config.asset.id, digest: config.asset.digest },
			commit: "test-commit",
		},
		preview: {
			rounds: [0, 1].map(() => ({
				media: config.previewMedia,
				metrics: { elapsedMs: 5000, p95IntervalMs: 9 },
				rawEvents: {
					rafCallbacks: Math.round(600 * fpsScale),
					previewFrames: Math.round(300 * fpsScale),
					decoderFrames: Math.round(290 * fpsScale),
					compositorFrames: Math.round(285 * fpsScale),
					intervalSamples: 300,
				},
			})),
		},
		export: {
			media: config.exportMedia,
			metrics: {
				elapsedMs: 7000,
				durationMs: 7000,
				outputFrames: 210,
				width: 4096,
				height: 3072,
				frameRate: "30000/1001",
			},
			rawEvents: { encodedFrames: 210 },
		},
	};
}

function runs() {
	return [run(), run(), run()];
}

test("baseline filenames isolate each Runner and host identity", () => {
	const first = baselineFilename({
		caseId: "normal",
		identity: {
			runner: "21",
			runnerSystemId: "s_one",
			machineFingerprint: "sha256:first",
		},
	});
	const second = baselineFilename({
		caseId: "normal",
		identity: {
			runner: "22",
			runnerSystemId: "s_two",
			machineFingerprint: "sha256:second",
		},
	});
	assert.notEqual(first, second);
	assert.match(first, /^normal-baseline-[a-f0-9]{16}\.json$/);
});

test("extracts only the requested case from root inputs", () => {
	assert.equal(
		caseFromRoot(
			{ normal: { id: "normal" }, panorama: { id: "panorama" } },
			"normal",
			"evidence",
		).id,
		"normal",
	);
	assert.throws(
		() => caseFromRoot({ normal: {} }, "panorama", "evidence"),
		/missing case panorama/,
	);
});
test("persists a calibrated baseline once and refuses to overwrite it", async () => {
	const root = mkdtempSync(join(tmpdir(), "perf-baseline-"));
	const path = join(root, "normal-baseline.json");
	try {
		const result = await persistBaseline({
			runs: runs(),
			config,
			outputPath: path,
			source: { commit: "test-commit" },
		});
		assert.equal(result.status, "calibrated");
		const saved = JSON.parse(readFileSync(path, "utf8"));
		assert.equal(saved.status, "calibrated");
		assert.equal(saved.previewRounds.length, 2);
		await assert.rejects(
			persistBaseline({ runs: runs(), config, outputPath: path }),
			/already exists/,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("writes separate immutable baselines for different Runner identities", async () => {
	const root = mkdtempSync(join(tmpdir(), "perf-runner-baseline-"));
	try {
		const firstPath = join(root, "normal-runner-1-baseline.json");
		const secondPath = join(root, "normal-runner-2-baseline.json");
		const firstRuns = runs();
		const secondRuns = runs().map((value) => ({
			...value,
			identity: {
				...value.identity,
				environment: {
					runner: "runner-2",
					runnerSystemId: "s_two",
					machineFingerprint: "sha256:two",
				},
			},
		}));
		const first = await persistBaseline({
			runs: firstRuns,
			config,
			outputPath: firstPath,
		});
		const second = await persistBaseline({
			runs: secondRuns,
			config,
			outputPath: secondPath,
		});
		assert.notEqual(
			first.baseline.identity.environment.machineFingerprint,
			second.baseline.identity.environment.machineFingerprint,
		);
		assert.throws(() => readFileSync(join(root, "baseline.json")));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("does not persist a candidate containing invalid measurements", async () => {
	const root = mkdtempSync(join(tmpdir(), "perf-baseline-invalid-"));
	const path = join(root, "baseline.json");
	const noisy = runs();
	noisy[2].export.metrics.elapsedMs = Number.NaN;
	try {
		await assert.rejects(
			persistBaseline({ runs: noisy, config, outputPath: path }),
			/invalid/,
		);
		assert.throws(() => readFileSync(path));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("compares a single evidence file to baseline and returns incomparable on runner switch", async () => {
	const root = mkdtempSync(join(tmpdir(), "perf-compare-"));
	const baselinePath = join(root, "baseline.json");
	const runPath = join(root, "run.json");
	try {
		await persistBaseline({ runs: runs(), config, outputPath: baselinePath });
		writeFileSync(runPath, JSON.stringify(run({ fpsScale: 0.5 })));
		const regression = await compareRunFile({ baselinePath, runPath, config });
		assert.equal(regression.status, "regression");
		writeFileSync(
			runPath,
			JSON.stringify(
				run({
					environment: {
						runner: "22",
						runnerSystemId: "s_two",
						machineFingerprint: "sha256:two",
					},
				}),
			),
		);
		const incomparable = await compareRunFile({
			baselinePath,
			runPath,
			config,
		});
		assert.equal(incomparable.status, "incomparable");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
