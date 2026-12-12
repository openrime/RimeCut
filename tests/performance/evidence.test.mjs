import assert from "node:assert/strict";
import test from "node:test";

import {
	compareEvidence,
	createBaseline,
	validateEvidenceRun,
} from "../../scripts/performance/evidence.mjs";

const config = {
	id: "preview-export-1080p",
	digest: "sha256:performance-config-v1",
	previewMedia: { id: "preview-main-video", kind: "video" },
	exportMedia: { id: "export-main-video", kind: "video" },
	asset: { id: "city-walk-10s", digest: "sha256:city-walk-fixture-v1" },
	export: {
		frameRate: "30000/1001",
		expectedOutputFrames: 300,
		outputFrameTolerance: 1,
		width: 1920,
		height: 1080,
		durationMs: 10_010,
		durationToleranceMs: 20,
	},
};

function fixtureRun({
	previewRounds = [
		{ elapsedMs: 1_001, p95IntervalMs: 34 },
		{ elapsedMs: 1_000, p95IntervalMs: 33 },
	],
	exportElapsedMs = 10_010,
} = {}) {
	return {
		identity: {
			environment: {
				os: "linux",
				runner: "perf-a",
				runnerSystemId: "s_runner_manager_001",
				machineFingerprint: "sha256:manager-one-machine-a",
				node: "22.12.0",
			},
			config: { id: config.id, digest: config.digest },
			asset: { id: config.asset.id, digest: config.asset.digest },
			commit: "can-vary",
		},
		preview: {
			rounds: previewRounds.map(({ elapsedMs, p95IntervalMs }) => ({
				media: { id: config.previewMedia.id, kind: config.previewMedia.kind },
				metrics: { elapsedMs, p95IntervalMs },
				rawEvents: {
					renderedFrames: 300,
					intervalSamples: 299,
					rafCallbacks: 600,
					previewFrames: 300,
					decoderFrames: 300,
					compositorFrames: 300,
				},
			})),
		},
		export: {
			media: { id: config.exportMedia.id, kind: config.exportMedia.kind },
			metrics: {
				elapsedMs: exportElapsedMs,
				outputFrames: 300,
				width: 1920,
				height: 1080,
				durationMs: 10_010,
				frameRate: "30000/1001",
			},
			rawEvents: { encodedFrames: 300 },
		},
	};
}

function threeValidRuns() {
	return [
		fixtureRun(),
		fixtureRun({
			previewRounds: [
				{ elapsedMs: 1_000, p95IntervalMs: 33 },
				{ elapsedMs: 1_002, p95IntervalMs: 34 },
			],
			exportElapsedMs: 10_000,
		}),
		fixtureRun({
			previewRounds: [
				{ elapsedMs: 1_002, p95IntervalMs: 34 },
				{ elapsedMs: 1_001, p95IntervalMs: 33 },
			],
			exportElapsedMs: 10_020,
		}),
	];
}

function baseline() {
	const result = createBaseline({ runs: threeValidRuns(), config });
	assert.equal(result.status, "baseline-candidate");
	return result.baseline;
}

test("creates a stable baseline from exactly three valid fixture runs and passes a matching commit", () => {
	const result = createBaseline({ runs: threeValidRuns(), config });
	assert.equal(result.baseline.previewRounds.length, 2);
	assert.equal(
		result.baseline.export.framesPerSecond,
		(300000 / 10010 + 30 + 300000 / 10020) / 3,
	);

	const comparison = compareEvidence({
		baseline: result.baseline,
		run: fixtureRun(),
		config,
	});
	assert.equal(comparison.status, "passed");
	assert.ok(
		comparison.evidence.some(
			(item) => item.field === "preview.rounds[0].rafFps",
		),
	);
});

test("detects FPS drops over 25 percent and p95 regressions over both limits", () => {
	const run = fixtureRun({
		previewRounds: [
			{ elapsedMs: 1_500, p95IntervalMs: 42 },
			{ elapsedMs: 1_000, p95IntervalMs: 33 },
		],
	});
	const comparison = compareEvidence({ baseline: baseline(), run, config });
	assert.equal(comparison.status, "regression");
	assert.deepEqual(
		comparison.evidence
			.filter((item) => item.status === "regression")
			.map((item) => item.field),
		[
			"preview.rounds[0].rafFps",
			"preview.rounds[0].previewFps",
			"preview.rounds[0].decoderFps",
			"preview.rounds[0].compositorFps",
			"preview.rounds[0].p95IntervalMs",
		],
	);
	assert.ok(
		comparison.evidence.every(
			(item) => "expected" in item && "actual" in item && "delta" in item,
		),
	);
});

test("requires raw rAF, Preview, Decoder, and Compositor counters", () => {
	for (const field of [
		"rafCallbacks",
		"previewFrames",
		"decoderFrames",
		"compositorFrames",
	]) {
		const run = fixtureRun();
		delete run.preview.rounds[0].rawEvents[field];
		const result = validateEvidenceRun({ run, config });
		assert.equal(result.status, "invalid", field);
		assert.ok(result.evidence.some((item) => item.field.includes(field)));
	}
});

test("rejects missing rounds, metrics, raw event counters, and nonfinite or negative metrics", () => {
	for (const mutate of [
		(run) => (run.preview.rounds = []),
		(run) => delete run.preview.rounds[0].metrics.p95IntervalMs,
		(run) => delete run.preview.rounds[0].rawEvents.intervalSamples,
		(run) => delete run.export.rawEvents.encodedFrames,
		(run) => (run.preview.rounds[0].metrics.elapsedMs = Number.NaN),
		(run) => (run.preview.rounds[0].metrics.p95IntervalMs = -1),
	]) {
		const run = fixtureRun();
		mutate(run);
		const result = validateEvidenceRun({ run, config });
		assert.equal(result.status, "invalid");
		assert.ok(result.evidence.some((item) => item.status === "invalid"));
	}
});

test("requires stable performance runner and machine identities and compares them exactly", () => {
	const run = fixtureRun();
	delete run.identity.environment.runner;
	delete run.identity.environment.runnerSystemId;
	delete run.identity.environment.machineFingerprint;
	assert.equal(validateEvidenceRun({ run, config }).status, "invalid");

	const calibrated = baseline();
	const changedMachine = fixtureRun();
	calibrated.identity.environment = {
		...changedMachine.identity.environment,
		runnerDescription: "perf-a",
	};
	changedMachine.identity.environment.runner = "perf-a";
	changedMachine.identity.environment.runnerSystemId = "s_runner_manager_001";
	changedMachine.identity.environment.machineFingerprint =
		"sha256:manager-one-machine-a";
	const result = compareEvidence({
		baseline: calibrated,
		run: changedMachine,
		config,
	});
	assert.equal(result.status, "incomparable");
	assert.ok(
		result.evidence.some((item) => item.field === "identity.environment"),
	);
});

test("rejects wrong media or asset identities and missing environment/config identity", () => {
	for (const mutate of [
		(run) => (run.preview.rounds[0].media.id = "wrong-preview-stream"),
		(run) => (run.export.media.id = "wrong-export-stream"),
		(run) => (run.identity.asset.digest = "sha256:other-asset"),
		(run) => delete run.identity.environment,
		(run) => delete run.identity.config.digest,
	]) {
		const run = fixtureRun();
		mutate(run);
		assert.equal(validateEvidenceRun({ run, config }).status, "invalid");
	}
});

test("rejects invalid export dimensions, output frame count, and duration", () => {
	for (const mutate of [
		(run) => (run.export.metrics.width = 1280),
		(run) => (run.export.metrics.outputFrames = 297),
		(run) => (run.export.metrics.durationMs = 10_100),
	]) {
		const run = fixtureRun();
		mutate(run);
		const result = validateEvidenceRun({ run, config });
		assert.equal(result.status, "invalid");
		assert.ok(result.evidence.some((item) => item.field.startsWith("export.")));
	}
});

test("averages all three valid samples despite large fluctuations", () => {
	assert.equal(
		createBaseline({ runs: threeValidRuns().slice(0, 2), config }).status,
		"invalid",
	);
	const runs = [1000, 2000, 5000].map((elapsedMs) =>
		fixtureRun({
			previewRounds: [
				{ elapsedMs, p95IntervalMs: elapsedMs / 100 },
				{ elapsedMs: 1000, p95IntervalMs: 33 },
			],
			exportElapsedMs: elapsedMs,
		}),
	);
	const result = createBaseline({ runs, config });
	assert.equal(result.status, "baseline-candidate");
	for (const metric of ["raf", "preview", "decoder", "compositor"]) {
		const frames = metric === "raf" ? 600 : 300;
		assert.equal(
			result.baseline.previewRounds[0].fps[metric],
			(frames + frames / 2 + frames / 5) / 3,
		);
	}
	assert.equal(
		result.baseline.previewRounds[0].p95IntervalMs,
		(10 + 20 + 50) / 3,
	);
	assert.equal(result.baseline.export.framesPerSecond, (300 + 150 + 60) / 3);
	assert.ok(result.evidence.every((item) => item.status === "passed"));
});

test("allows exactly 25 percent FPS loss but rejects larger loss independently for each counter and export", () => {
	const calibrated = createBaseline({
		runs: [fixtureRun(), fixtureRun(), fixtureRun()],
		config,
	}).baseline;
	for (const field of [
		"rafCallbacks",
		"previewFrames",
		"decoderFrames",
		"compositorFrames",
		"export",
	]) {
		for (const scale of [0.75, 0.74]) {
			const run = fixtureRun();
			if (field === "export") run.export.metrics.elapsedMs /= scale;
			else run.preview.rounds[0].rawEvents[field] *= scale;
			const result = compareEvidence({ baseline: calibrated, run, config });
			assert.equal(
				result.status,
				scale === 0.75 ? "passed" : "regression",
				`${field} ${scale}`,
			);
		}
	}
});

test("marks changed environment as incomparable while allowing commits to vary", () => {
	const committedRun = fixtureRun();
	committedRun.identity.commit = "another-commit";
	assert.equal(
		compareEvidence({ baseline: baseline(), run: committedRun, config }).status,
		"passed",
	);

	committedRun.identity.environment.runner = "perf-b";
	const result = compareEvidence({
		baseline: baseline(),
		run: committedRun,
		config,
	});
	assert.equal(result.status, "incomparable");
	assert.ok(
		result.evidence.some((item) => item.field === "identity.environment"),
	);
});

function strictConfig() {
	return {
		...config,
		preview: {
			rounds: 2,
			warmupMs: 2000,
			measureMs: 5000,
			windowToleranceMs: 250,
			sourceStartSeconds: 0,
			playbackRate: 1,
			decoderCountingRule: "primary-logical-frame",
		},
		export: {
			...config.export,
			codec: "h264",
			audioStreams: 1,
			includeAudio: true,
		},
	};
}

function strictRun() {
	const run = fixtureRun({
		previewRounds: [
			{ elapsedMs: 5000, p95IntervalMs: 16 },
			{ elapsedMs: 5000, p95IntervalMs: 16 },
		],
	});
	run.preview.rounds.forEach((round) => {
		round.decoderCountingRule = "primary-logical-frame";
		round.metrics = {
			...round.metrics,
			warmupMs: 2000,
			sourceStartSeconds: 0,
			playbackRate: 1,
			playbackAdvanceSeconds: 5,
		};
		round.trace = { rafIntervalsMs: [16, 17] };
		round.buckets = [
			{
				elapsedMs: 1000,
				rafCallbacks: 60,
				previewFrames: 30,
				decoderFrames: 30,
				compositorFrames: 30,
				intervalSamples: 59,
			},
		];
	});
	run.export.metrics = {
		...run.export.metrics,
		codec: "h264",
		audioStreams: 1,
	};
	return run;
}

test("strict preview rejects incomplete schedule or raw trace and accepts zero counters", () => {
	const strict = strictConfig();
	for (const mutate of [
		(run) => (run.preview.rounds = [run.preview.rounds[0]]),
		(run) => (run.preview.rounds[0].metrics.warmupMs = 1999),
		(run) => (run.preview.rounds[0].metrics.sourceStartSeconds = 1),
		(run) => (run.preview.rounds[0].metrics.elapsedMs = 5251),
		(run) => delete run.preview.rounds[0].trace,
		(run) => (run.preview.rounds[0].errors = ["capture failed"]),
	]) {
		const run = strictRun();
		mutate(run);
		assert.equal(
			validateEvidenceRun({ run, config: strict }).status,
			"invalid",
		);
	}
	const zero = strictRun();
	for (const field of [
		"rafCallbacks",
		"previewFrames",
		"decoderFrames",
		"compositorFrames",
	])
		zero.preview.rounds[0].rawEvents[field] = 0;
	assert.equal(
		validateEvidenceRun({ run: zero, config: strict }).status,
		"passed",
	);
});

test("compares playback and export FPS independently and rejects corrupt baselines", () => {
	const strict = strictConfig();
	const samples = [strictRun(), strictRun(), strictRun()];
	const candidate = createBaseline({ runs: samples, config: strict }).baseline;
	const playbackDrop = strictRun();
	playbackDrop.preview.rounds.forEach((round) => {
		round.metrics.playbackAdvanceSeconds = 4;
	});
	assert.equal(
		compareEvidence({ baseline: candidate, run: playbackDrop, config: strict })
			.status,
		"regression",
	);
	const exportDrop = strictRun();
	exportDrop.export.metrics.elapsedMs = 15_000;
	assert.equal(
		compareEvidence({ baseline: candidate, run: exportDrop, config: strict })
			.status,
		"regression",
	);
	candidate.previewRounds[0].fps.raf = Number.NaN;
	assert.equal(
		compareEvidence({ baseline: candidate, run: strictRun(), config: strict })
			.status,
		"invalid",
	);
});

test("requires encoded output count to match exactly", () => {
	const run = fixtureRun();
	run.export.rawEvents.encodedFrames = 299;
	assert.equal(validateEvidenceRun({ run, config }).status, "invalid");
});
