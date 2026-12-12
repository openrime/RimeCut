function isRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sameValue(left, right) {
	if (Array.isArray(left) && Array.isArray(right)) {
		return (
			left.length === right.length &&
			left.every((value, index) => sameValue(value, right[index]))
		);
	}
	if (isRecord(left) && isRecord(right)) {
		const leftKeys = Object.keys(left).sort();
		const rightKeys = Object.keys(right).sort();
		return (
			leftKeys.length === rightKeys.length &&
			leftKeys.every(
				(key, index) =>
					key === rightKeys[index] && sameValue(left[key], right[key]),
			)
		);
	}
	return Object.is(left, right);
}

function evidence(field, expected, actual, status, delta = null) {
	return { field, expected, actual, delta, status };
}

function mean(values) {
	return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function validNumber(value, { positive = false } = {}) {
	return Number.isFinite(value) && (positive ? value > 0 : value >= 0);
}

function parseFrameRate(value) {
	if (typeof value !== "string") return null;
	const match = /^(\d+)\/(\d+)$/.exec(value);
	if (!match) return null;
	const numerator = Number(match[1]);
	const denominator = Number(match[2]);
	if (
		!Number.isSafeInteger(numerator) ||
		!Number.isSafeInteger(denominator) ||
		numerator <= 0 ||
		denominator <= 0
	) {
		return null;
	}
	return numerator / denominator;
}

function validateConfig(config) {
	const issues = [];
	if (!isRecord(config))
		return {
			issues: [evidence("config", "a config object", config, "invalid")],
		};
	for (const field of ["id", "digest"])
		if (typeof config[field] !== "string" || !config[field])
			issues.push(
				evidence(
					`config.${field}`,
					"a non-empty string",
					config[field],
					"invalid",
				),
			);
	for (const field of ["previewMedia", "exportMedia", "asset"])
		if (
			!isRecord(config[field]) ||
			typeof config[field].id !== "string" ||
			!config[field].id
		)
			issues.push(
				evidence(
					`config.${field}.id`,
					"a non-empty string",
					config[field]?.id,
					"invalid",
				),
			);
	for (const field of ["previewMedia", "exportMedia"])
		if (typeof config[field]?.kind !== "string" || !config[field].kind)
			issues.push(
				evidence(
					`config.${field}.kind`,
					"a media kind",
					config[field]?.kind,
					"invalid",
				),
			);
	if (typeof config.asset?.digest !== "string" || !config.asset.digest)
		issues.push(
			evidence(
				"config.asset.digest",
				"a non-empty string",
				config.asset?.digest,
				"invalid",
			),
		);
	if (config.preview !== undefined) {
		const preview = config.preview;
		if (!isRecord(preview))
			issues.push(
				evidence("config.preview", "a preview contract", preview, "invalid"),
			);
		else {
			for (const [field, expected] of [
				["rounds", 2],
				["warmupMs", 2000],
				["measureMs", 5000],
				["sourceStartSeconds", 0],
				["playbackRate", 1],
				["decoderCountingRule", "primary-logical-frame"],
			])
				if (preview[field] !== expected)
					issues.push(
						evidence(
							`config.preview.${field}`,
							expected,
							preview[field],
							"invalid",
						),
					);
			if (preview.windowToleranceMs !== 250)
				issues.push(
					evidence(
						"config.preview.windowToleranceMs",
						250,
						preview.windowToleranceMs,
						"invalid",
					),
				);
		}
	}
	const output = config.export;
	if (!isRecord(output))
		return {
			issues: [
				...issues,
				evidence("config.export", "an export contract", output, "invalid"),
			],
		};
	if (parseFrameRate(output.frameRate) === null)
		issues.push(
			evidence(
				"config.export.frameRate",
				"a positive rational frame rate",
				output.frameRate,
				"invalid",
			),
		);
	for (const field of [
		"expectedOutputFrames",
		"outputFrameTolerance",
		"width",
		"height",
		"durationMs",
		"durationToleranceMs",
	])
		if (!validNumber(output[field]))
			issues.push(
				evidence(
					`config.export.${field}`,
					"a finite non-negative number",
					output[field],
					"invalid",
				),
			);
	for (const field of ["codec", "audioStreams"])
		if (
			output[field] !== undefined &&
			(field === "codec"
				? typeof output[field] !== "string" || !output[field]
				: !validNumber(output[field], { integer: true }))
		)
			issues.push(
				evidence(
					`config.export.${field}`,
					"valid optional real-driver metadata",
					output[field],
					"invalid",
				),
			);
	if (
		output.includeAudio !== undefined &&
		typeof output.includeAudio !== "boolean"
	)
		issues.push(
			evidence(
				"config.export.includeAudio",
				"a boolean",
				output.includeAudio,
				"invalid",
			),
		);
	return { issues };
}

function identityIssue(issues, identity, config) {
	if (!isRecord(identity)) {
		issues.push(
			evidence("identity", "an identity object", identity, "invalid"),
		);
		return;
	}
	const runnerFields = ["runner", "runnerSystemId", "machineFingerprint"];
	for (const field of runnerFields) {
		if (
			typeof identity.environment?.[field] !== "string" ||
			identity.environment[field].length === 0
		) {
			issues.push(
				evidence(
					`identity.environment.${field}`,
					"a non-empty stable runner identity",
					identity.environment?.[field],
					"invalid",
				),
			);
		}
	}
	for (const [field, expected] of [
		["config", { id: config.id, digest: config.digest }],
		["asset", { id: config.asset.id, digest: config.asset.digest }],
	]) {
		if (!isRecord(identity[field]) || !sameValue(identity[field], expected)) {
			issues.push(
				evidence(`identity.${field}`, expected, identity[field], "invalid"),
			);
		}
	}
}

function validateMedia(issues, actual, expected, field) {
	if (!sameValue(actual, expected)) {
		issues.push(evidence(field, expected, actual, "invalid"));
	}
}

function validateMetric(
	issues,
	metrics,
	field,
	{ positive = false, integer = false, label = field } = {},
) {
	const value = metrics?.[field];
	if (
		!validNumber(value, { positive }) ||
		(integer && !Number.isInteger(value))
	) {
		issues.push(
			evidence(
				label,
				positive ? "a finite positive number" : "a finite non-negative number",
				value,
				"invalid",
			),
		);
	}
}

function validateStrictPreviewRound(issues, round, prefix, preview) {
	for (const field of ["warmupMs", "sourceStartSeconds", "playbackRate"])
		if (round?.metrics?.[field] !== preview[field])
			issues.push(
				evidence(
					`${prefix}.metrics.${field}`,
					preview[field],
					round?.metrics?.[field],
					"invalid",
				),
			);
	if (round?.decoderCountingRule !== preview.decoderCountingRule)
		issues.push(
			evidence(
				`${prefix}.decoderCountingRule`,
				preview.decoderCountingRule,
				round?.decoderCountingRule,
				"invalid",
			),
		);
	const elapsed = round?.metrics?.elapsedMs;
	if (
		Number.isFinite(elapsed) &&
		Math.abs(elapsed - preview.measureMs) > preview.windowToleranceMs
	)
		issues.push(
			evidence(
				`${prefix}.metrics.elapsedMs`,
				preview.measureMs,
				elapsed,
				"invalid",
				elapsed - preview.measureMs,
			),
		);
	const advance = round?.metrics?.playbackAdvanceSeconds;
	if (!validNumber(advance))
		issues.push(
			evidence(
				`${prefix}.metrics.playbackAdvanceSeconds`,
				"a finite non-negative source advance",
				advance,
				"invalid",
			),
		);
	if (
		!isRecord(round?.trace) ||
		!Array.isArray(round.trace.rafIntervalsMs) ||
		round.trace.rafIntervalsMs.length === 0 ||
		round.trace.rafIntervalsMs.some((value) => !validNumber(value))
	)
		issues.push(
			evidence(
				`${prefix}.trace.rafIntervalsMs`,
				"a non-empty finite raw trace",
				round?.trace?.rafIntervalsMs,
				"invalid",
			),
		);
	if (!Array.isArray(round?.buckets) || round.buckets.length === 0)
		issues.push(
			evidence(
				`${prefix}.buckets`,
				"a non-empty raw counter trace",
				round?.buckets,
				"invalid",
			),
		);
	for (const errors of [round?.errors, round?.trace?.errors])
		if (errors !== undefined && (!Array.isArray(errors) || errors.length > 0))
			issues.push(
				evidence(`${prefix}.errors`, "an empty error list", errors, "invalid"),
			);
}

export function validateEvidenceRun({ run, config }) {
	const configResult = validateConfig(config);
	const issues = [...configResult.issues];
	if (issues.length > 0) return { status: "invalid", evidence: issues };
	if (!isRecord(run)) {
		issues.push(evidence("run", "an evidence run", run, "invalid"));
		return { status: "invalid", evidence: issues };
	}
	identityIssue(issues, run.identity, config);
	if (typeof run.identity?.commit !== "string" || !run.identity.commit)
		issues.push(
			evidence(
				"identity.commit",
				"a non-empty source commit",
				run.identity?.commit,
				"invalid",
			),
		);
	const strictPreview = config.preview !== undefined;
	const rounds = run.preview?.rounds;
	if (
		!Array.isArray(rounds) ||
		rounds.length === 0 ||
		(strictPreview && rounds.length !== 2)
	)
		issues.push(
			evidence(
				"preview.rounds",
				strictPreview
					? "exactly 2 preview rounds"
					: "at least one preview round",
				rounds,
				"invalid",
			),
		);
	const normalizedRounds = [];
	if (Array.isArray(rounds)) {
		rounds.forEach((round, index) => {
			const prefix = `preview.rounds[${index}]`;
			validateMedia(
				issues,
				round?.media,
				config.previewMedia,
				`${prefix}.media`,
			);
			validateMetric(issues, round?.metrics, "elapsedMs", {
				positive: true,
				label: `${prefix}.metrics.elapsedMs`,
			});
			for (const field of [
				"rafCallbacks",
				"previewFrames",
				"decoderFrames",
				"compositorFrames",
				"intervalSamples",
			]) {
				validateMetric(issues, round?.rawEvents, field, {
					integer: true,
					label: `${prefix}.rawEvents.${field}`,
				});
				if (!Number.isFinite(round?.rawEvents?.[field])) {
					issues.push(
						evidence(
							`${prefix}.rawEvents.${field}`,
							"a finite event count",
							round?.rawEvents?.[field],
							"invalid",
						),
					);
				}
			}
			validateMetric(issues, round?.metrics, "p95IntervalMs", {
				label: `${prefix}.metrics.p95IntervalMs`,
			});
			if (strictPreview)
				validateStrictPreviewRound(issues, round, prefix, config.preview);
			const playbackRateRatio =
				strictPreview &&
				validNumber(round?.metrics?.playbackAdvanceSeconds) &&
				validNumber(round?.metrics?.elapsedMs, { positive: true })
					? round.metrics.playbackAdvanceSeconds /
						((round.metrics.elapsedMs / 1000) * config.preview.playbackRate)
					: null;
			const fpsMetrics = Object.fromEntries(
				[
					["raf", "rafCallbacks"],
					["preview", "previewFrames"],
					["decoder", "decoderFrames"],
					["compositor", "compositorFrames"],
				].map(([name, field]) => [
					name,
					validNumber(round?.rawEvents?.[field]) &&
					validNumber(round?.metrics?.elapsedMs, { positive: true })
						? (round.rawEvents[field] * 1_000) / round.metrics.elapsedMs
						: null,
				]),
			);
			if (
				Object.values(fpsMetrics).some((value) => value === null) ||
				!validNumber(round?.metrics?.p95IntervalMs) ||
				(strictPreview && !validNumber(playbackRateRatio))
			) {
				issues.push(
					evidence(
						`${prefix}.fps`,
						"four finite FPS rates, advance ratio, and a valid p95 interval",
						fpsMetrics,
						"invalid",
					),
				);
				return;
			}
			normalizedRounds.push({
				fps: fpsMetrics,
				p95IntervalMs: round.metrics.p95IntervalMs,
				...(strictPreview ? { playbackRateRatio } : {}),
			});
		});
	}
	const output = run.export;
	validateMedia(issues, output?.media, config.exportMedia, "export.media");
	for (const field of ["elapsedMs", "durationMs"])
		validateMetric(issues, output?.metrics, field, {
			positive: true,
			label: `export.metrics.${field}`,
		});
	for (const field of ["outputFrames", "width", "height"])
		validateMetric(issues, output?.metrics, field, {
			positive: true,
			integer: true,
			label: `export.metrics.${field}`,
		});
	validateMetric(issues, output?.rawEvents, "encodedFrames", {
		positive: true,
		integer: true,
		label: "export.rawEvents.encodedFrames",
	});
	if (validNumber(output?.metrics?.outputFrames, { positive: true })) {
		if (output.metrics.outputFrames !== config.export.expectedOutputFrames)
			issues.push(
				evidence(
					"export.outputFrames",
					config.export.expectedOutputFrames,
					output.metrics.outputFrames,
					"invalid",
					output.metrics.outputFrames - config.export.expectedOutputFrames,
				),
			);
		if (
			validNumber(output?.rawEvents?.encodedFrames, { positive: true }) &&
			output.rawEvents.encodedFrames !== output.metrics.outputFrames
		)
			issues.push(
				evidence(
					"export.encodedFrames",
					output.metrics.outputFrames,
					output.rawEvents.encodedFrames,
					"invalid",
					output.rawEvents.encodedFrames - output.metrics.outputFrames,
				),
			);
	}
	for (const field of ["width", "height"]) {
		if (
			validNumber(output?.metrics?.[field]) &&
			output.metrics[field] !== config.export[field]
		) {
			issues.push(
				evidence(
					`export.${field}`,
					config.export[field],
					output.metrics[field],
					"invalid",
					output.metrics[field] - config.export[field],
				),
			);
		}
	}
	if (
		validNumber(output?.metrics?.durationMs, { positive: true }) &&
		Math.abs(output.metrics.durationMs - config.export.durationMs) >
			config.export.durationToleranceMs
	) {
		issues.push(
			evidence(
				"export.durationMs",
				config.export.durationMs,
				output.metrics.durationMs,
				"invalid",
				output.metrics.durationMs - config.export.durationMs,
			),
		);
	}
	for (const field of ["frameRate", "codec", "audioStreams"])
		if (
			config.export[field] !== undefined &&
			!sameValue(output?.metrics?.[field], config.export[field])
		)
			issues.push(
				evidence(
					`export.${field}`,
					config.export[field],
					output?.metrics?.[field],
					"invalid",
				),
			);
	if (
		config.export.includeAudio !== undefined &&
		(!Number.isInteger(output?.metrics?.audioStreams) ||
			output.metrics.audioStreams !== (config.export.includeAudio ? 1 : 0))
	)
		issues.push(
			evidence(
				"export.audioStreams",
				config.export.includeAudio ? 1 : 0,
				output?.metrics?.audioStreams,
				"invalid",
			),
		);
	if (issues.length > 0) return { status: "invalid", evidence: issues };
	return {
		status: "passed",
		evidence: [],
		normalized: {
			identity: {
				environment: run.identity.environment,
				config: run.identity.config,
				asset: run.identity.asset,
				commit: run.identity.commit,
			},
			previewRounds: normalizedRounds,
			export: {
				framesPerSecond:
					(output.metrics.outputFrames * 1_000) / output.metrics.elapsedMs,
			},
		},
	};
}

function calibrationEvidence(field, values) {
	if (!values.every((value) => validNumber(value)))
		return evidence(
			field,
			"finite non-negative calibration values",
			values,
			"invalid",
		);
	const expected = mean(values);
	const actual = Math.max(...values) - Math.min(...values);
	const fraction =
		expected === 0 ? (actual === 0 ? 0 : Infinity) : actual / expected;
	return evidence(field, expected, actual, "passed", fraction);
}

export function createBaseline({ runs, config }) {
	if (!Array.isArray(runs) || runs.length !== 3) {
		return {
			status: "invalid",
			evidence: [
				evidence(
					"runs",
					"exactly 3 runs",
					Array.isArray(runs) ? runs.length : runs,
					"invalid",
				),
			],
		};
	}
	const validations = runs.map((run) => validateEvidenceRun({ run, config }));
	const invalid = validations.flatMap((result, index) =>
		result.status === "invalid"
			? result.evidence.map((item) => ({
					...item,
					field: `runs[${index}].${item.field}`,
				}))
			: [],
	);
	if (invalid.length > 0) return { status: "invalid", evidence: invalid };
	const first = validations[0].normalized;
	const identityFields = ["environment", "config", "asset", "commit"];
	const incompatible = validations
		.slice(1)
		.flatMap((result, index) =>
			identityFields
				.filter(
					(field) =>
						!sameValue(
							first.identity[field],
							result.normalized.identity[field],
						),
				)
				.map((field) =>
					evidence(
						`runs[${index + 1}].identity.${field}`,
						first.identity[field],
						result.normalized.identity[field],
						"invalid",
					),
				),
		);
	if (incompatible.length > 0)
		return { status: "invalid", evidence: incompatible };
	const calibration = [];
	for (let index = 0; index < first.previewRounds.length; index += 1) {
		for (const metric of [
			"raf",
			"preview",
			"decoder",
			"compositor",
			"p95IntervalMs",
			...(first.previewRounds[index].playbackRateRatio === undefined
				? []
				: ["playbackRateRatio"]),
		]) {
			calibration.push(
				calibrationEvidence(
					`preview.rounds[${index}].${metric}`,
					validations.map((result) =>
						metric === "p95IntervalMs"
							? result.normalized.previewRounds[index].p95IntervalMs
							: metric === "playbackRateRatio"
								? result.normalized.previewRounds[index].playbackRateRatio
								: result.normalized.previewRounds[index].fps[metric],
					),
				),
			);
		}
	}
	calibration.push(
		calibrationEvidence(
			"export.framesPerSecond",
			validations.map((result) => result.normalized.export.framesPerSecond),
		),
	);
	if (calibration.some((item) => item.status === "invalid"))
		return { status: "invalid", evidence: calibration };
	return {
		status: "baseline-candidate",
		evidence: calibration,
		baseline: {
			identity: first.identity,
			previewRounds: first.previewRounds.map((_, index) => ({
				fps: Object.fromEntries(
					["raf", "preview", "decoder", "compositor"].map((metric) => [
						metric,
						mean(
							validations.map(
								(result) => result.normalized.previewRounds[index].fps[metric],
							),
						),
					]),
				),
				p95IntervalMs: mean(
					validations.map(
						(result) => result.normalized.previewRounds[index].p95IntervalMs,
					),
				),
				...(first.previewRounds[index].playbackRateRatio === undefined
					? {}
					: {
							playbackRateRatio: mean(
								validations.map(
									(result) =>
										result.normalized.previewRounds[index].playbackRateRatio,
								),
							),
						}),
			})),
			export: {
				framesPerSecond: mean(
					validations.map((result) => result.normalized.export.framesPerSecond),
				),
			},
		},
	};
}

function validateBaseline(baseline) {
	if (
		!isRecord(baseline) ||
		!isRecord(baseline.identity) ||
		!Array.isArray(baseline.previewRounds) ||
		!isRecord(baseline.export)
	)
		return [
			evidence(
				"baseline",
				"a baseline created from valid runs",
				baseline,
				"invalid",
			),
		];
	const issues = [];
	for (const field of ["environment", "config", "asset", "commit"])
		if (baseline.identity[field] === undefined)
			issues.push(
				evidence(
					`baseline.identity.${field}`,
					"a calibrated identity",
					baseline.identity[field],
					"invalid",
				),
			);
	baseline.previewRounds.forEach((round, index) => {
		for (const metric of ["raf", "preview", "decoder", "compositor"])
			if (!validNumber(round?.fps?.[metric]))
				issues.push(
					evidence(
						`baseline.previewRounds[${index}].fps.${metric}`,
						"a finite non-negative rate",
						round?.fps?.[metric],
						"invalid",
					),
				);
		if (!validNumber(round?.p95IntervalMs))
			issues.push(
				evidence(
					`baseline.previewRounds[${index}].p95IntervalMs`,
					"a finite non-negative interval",
					round?.p95IntervalMs,
					"invalid",
				),
			);
		if (
			round?.playbackRateRatio !== undefined &&
			!validNumber(round.playbackRateRatio)
		)
			issues.push(
				evidence(
					`baseline.previewRounds[${index}].playbackRateRatio`,
					"a finite non-negative rate",
					round.playbackRateRatio,
					"invalid",
				),
			);
	});
	if (!validNumber(baseline.export.framesPerSecond))
		issues.push(
			evidence(
				"baseline.export.framesPerSecond",
				"a finite non-negative rate",
				baseline.export.framesPerSecond,
				"invalid",
			),
		);
	return issues;
}
export function compareEvidence({ baseline, run, config }) {
	const validation = validateEvidenceRun({ run, config });
	if (validation.status === "invalid") return validation;
	const baselineIssues = validateBaseline(baseline);
	if (baselineIssues.length > 0)
		return { status: "invalid", evidence: baselineIssues };
	const identityEvidence = ["environment", "config", "asset"].map((field) =>
		evidence(
			`identity.${field}`,
			baseline.identity[field],
			validation.normalized.identity[field],
			sameValue(baseline.identity[field], validation.normalized.identity[field])
				? "passed"
				: "incomparable",
		),
	);
	if (identityEvidence.some((item) => item.status === "incomparable")) {
		return { status: "incomparable", evidence: identityEvidence };
	}
	if (
		baseline.previewRounds.length !== validation.normalized.previewRounds.length
	) {
		return {
			status: "incomparable",
			evidence: [
				evidence(
					"preview.rounds.length",
					baseline.previewRounds.length,
					validation.normalized.previewRounds.length,
					"incomparable",
					validation.normalized.previewRounds.length -
						baseline.previewRounds.length,
				),
			],
		};
	}
	const comparisons = [];
	baseline.previewRounds.forEach((expectedRound, index) => {
		const actualRound = validation.normalized.previewRounds[index];
		for (const metric of ["raf", "preview", "decoder", "compositor"]) {
			const expected = expectedRound.fps[metric];
			const actual = actualRound.fps[metric];
			const delta = actual - expected;
			comparisons.push(
				evidence(
					`preview.rounds[${index}].${metric}Fps`,
					expected,
					actual,
					actual < expected * 0.75 ? "regression" : "passed",
					delta,
				),
			);
		}
		const p95Delta = actualRound.p95IntervalMs - expectedRound.p95IntervalMs;
		if (expectedRound.playbackRateRatio !== undefined) {
			const delta =
				actualRound.playbackRateRatio - expectedRound.playbackRateRatio;
			const drop =
				expectedRound.playbackRateRatio === 0
					? 0
					: -delta / expectedRound.playbackRateRatio;
			comparisons.push(
				evidence(
					`preview.rounds[${index}].playbackRateRatio`,
					expectedRound.playbackRateRatio,
					actualRound.playbackRateRatio,
					drop > 0.1 ? "regression" : "passed",
					delta,
				),
			);
		}
		const p95Fraction =
			expectedRound.p95IntervalMs === 0
				? p95Delta > 0
					? Infinity
					: 0
				: p95Delta / expectedRound.p95IntervalMs;
		comparisons.push(
			evidence(
				`preview.rounds[${index}].p95IntervalMs`,
				expectedRound.p95IntervalMs,
				actualRound.p95IntervalMs,
				p95Fraction > 0.2 && p95Delta > 2 ? "regression" : "passed",
				p95Delta,
			),
		);
	});
	const exportDelta =
		validation.normalized.export.framesPerSecond -
		baseline.export.framesPerSecond;
	const exportRegressed =
		validation.normalized.export.framesPerSecond <
		baseline.export.framesPerSecond * 0.75;
	comparisons.push(
		evidence(
			"export.framesPerSecond",
			baseline.export.framesPerSecond,
			validation.normalized.export.framesPerSecond,
			exportRegressed ? "regression" : "passed",
			exportDelta,
		),
	);
	return {
		status: comparisons.some((item) => item.status === "regression")
			? "regression"
			: "passed",
		evidence: [...identityEvidence, ...comparisons],
	};
}
