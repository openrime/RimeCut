import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";

import {
	assertExportProbe,
	abortOnRenderFailure,
	buildChromeOptions,
	normalizeObserverSnapshot,
	parseArgs,
	percentile,
	resolveWebdriverIOModule,
} from "../../scripts/performance/browser-driver.mjs";

test("render failure aborts the active measurement and retains the first cause", async () => {
	const controller = new AbortController();
	abortOnRenderFailure(controller, { level: "warn", text: "WebGPU warning" });
	assert.equal(controller.signal.aborted, false);
	const { setTimeout } = await import("node:timers/promises");
	const warmup = setTimeout(60_000, undefined, { signal: controller.signal });
	abortOnRenderFailure(controller, {
		level: "error",
		text: "panicked at wgpu: createBuffer failed, size (48)",
	});
	await assert.rejects(warmup, { name: "AbortError" });
	assert.match(controller.signal.reason.message, /createBuffer failed/);
	abortOnRenderFailure(controller, {
		level: "error",
		text: "Headless preview render failed",
	});
	assert.match(controller.signal.reason.message, /createBuffer failed/);
});

test("browser driver accepts only a plan and evidence path", () => {
	assert.deepEqual(
		parseArgs(["--plan", "plan.json", "--evidence", "evidence.json"]),
		{
			plan: "plan.json",
			evidence: "evidence.json",
		},
	);
	assert.throws(
		() => parseArgs(["--plan", "plan.json"]),
		/--evidence is required/,
	);
	assert.throws(
		() => parseArgs(["--plan", "a", "--plan", "b", "--evidence", "out"]),
		/more than once/,
	);
	assert.throws(
		() => parseArgs(["--unknown", "a", "--evidence", "out"]),
		/unknown argument/,
	);
});

test("browser driver resolves WebdriverIO only from the UI automation installation", () => {
	const path = resolveWebdriverIOModule({
		root: "C:/work/rimecut",
		resolveModule: () =>
			"C:/work/rimecut/tests/ui_automation/node_modules/webdriverio/build/index.js",
	});
	assert.match(
		path.replaceAll("\\", "/"),
		/tests\/ui_automation\/node_modules\/webdriverio\/build\/index\.js$/,
	);
	assert.throws(
		() =>
			resolveWebdriverIOModule({
				root: "C:/work/rimecut",
				resolveModule: () =>
					"C:/work/rimecut/node_modules/webdriverio/build/index.js",
			}),
		/tests\/ui_automation/,
	);
});

test("browser driver configures a bounded visible Chrome session suitable for a real Runner", () => {
	const options = buildChromeOptions({
		downloadDirectory: "C:/outside/results/downloads",
	});
	assert.equal(options.browserName, "chrome");
	assert.equal(options.connectionRetryCount, 0);
	assert.equal(options.connectionRetryTimeout, 30_000);
	assert.equal(options.capabilities.browserName, "chrome");
	assert.equal(options.capabilities.browserVersion, "152.0.7977.75");
	assert.ok(
		options.capabilities["goog:chromeOptions"].args.includes(
			"--force-device-scale-factor=1",
		),
	);
	assert.ok(
		!options.capabilities["goog:chromeOptions"].args.some((arg) =>
			arg.startsWith("--headless"),
		),
	);
	assert.equal(
		options.capabilities["goog:chromeOptions"].prefs[
			"download.default_directory"
		].replaceAll("\\", "/"),
		resolve("C:/outside/results/downloads").replaceAll("\\", "/"),
	);
});

test("browser driver derives p95 from raw rAF intervals without a stale FPS value", () => {
	assert.equal(percentile([16, 17, 18, 100], 0.95), 100);
	assert.throws(() => percentile([], 0.95), /non-empty/);
	assert.throws(() => percentile([16, Number.NaN], 0.95), /finite/);
});

test("browser driver accepts zero raw counters but rejects missing observer counters", () => {
	const snapshot = {
		supportedMetrics: ["raf", "preview", "decoder", "compositor"],
		rawEvents: {
			rafCallbacks: 0,
			previewFrames: 0,
			decoderFrames: 0,
			compositorFrames: 0,
			intervalSamples: { ignored: true },
		},
		trace: { rafIntervalsMs: [0] },
		buckets: [],
	};
	assert.deepEqual(normalizeObserverSnapshot(snapshot).rawEvents, {
		rafCallbacks: 0,
		previewFrames: 0,
		decoderFrames: 0,
		compositorFrames: 0,
		intervalSamples: 1,
	});
	assert.throws(
		() =>
			normalizeObserverSnapshot({
				...snapshot,
				rawEvents: { ...snapshot.rawEvents, decoderFrames: undefined },
			}),
		/raw integer counters/,
	);
	assert.throws(
		() =>
			normalizeObserverSnapshot({
				...snapshot,
				supportedMetrics: ["raf", "preview"],
			}),
		/missing real metric instrumentation/,
	);
});

test("browser driver rejects exports missing dimensions, audio, rate, or counted frames", () => {
	const expected = {
		width: 4096,
		height: 3072,
		frameRate: "60000/1001",
		outputFrames: 420,
	};
	const valid = {
		streams: [
			{
				codec_type: "video",
				width: 4096,
				height: 3072,
				r_frame_rate: "60000/1001",
				codec_name: "h264",
				nb_read_frames: "420",
			},
			{ codec_type: "audio", codec_name: "aac" },
		],
		format: { duration: "7.000" },
	};
	assert.deepEqual(assertExportProbe({ probe: valid, expected }), {
		width: 4096,
		height: 3072,
		frameRate: "60000/1001",
		outputFrames: 420,
		durationMs: 7000,
		codec: "h264",
		audioStreams: 1,
	});
	for (const probe of [
		{ ...valid, streams: valid.streams.slice(1) },
		{
			...valid,
			streams: [{ ...valid.streams[0], width: 1 }, valid.streams[1]],
		},
		{
			...valid,
			streams: [
				{ ...valid.streams[0], r_frame_rate: "30/1" },
				valid.streams[1],
			],
		},
		{
			...valid,
			streams: [
				{ ...valid.streams[0], nb_read_frames: "419" },
				valid.streams[1],
			],
		},
	]) {
		assert.throws(
			() => assertExportProbe({ probe, expected }),
			/export (video|dimensions|frame rate|frame count)/,
		);
	}
	assert.throws(
		() =>
			assertExportProbe({
				probe: { ...valid, streams: [valid.streams[0]] },
				expected,
			}),
		/audio/,
	);
	assert.throws(
		() =>
			assertExportProbe({
				probe: {
					...valid,
					streams: [
						{ ...valid.streams[0], codec_name: "hevc" },
						valid.streams[1],
					],
				},
				expected,
			}),
		/H\.264/,
	);
	assert.throws(
		() =>
			assertExportProbe({
				probe: {
					...valid,
					streams: [
						valid.streams[0],
						{ ...valid.streams[1], codec_name: "opus" },
					],
				},
				expected,
			}),
		/AAC/,
	);
});
