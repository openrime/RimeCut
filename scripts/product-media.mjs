#!/usr/bin/env node
// Independent test oracle: uses system ffmpeg/ffprobe, never application codecs.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const manifestUrl = new URL(
	"../tests/contracts/media-core.v1.json",
	import.meta.url,
);
export async function loadMediaContract() {
	return JSON.parse(await readFile(manifestUrl, "utf8"));
}

function run(binary, args) {
	const result = spawnSync(binary, args, {
		shell: false,
		timeout: 120_000,
		maxBuffer: 64 * 1024 * 1024,
		windowsHide: true,
	});
	if (result.error) throw result.error;
	if (result.status !== 0)
		throw new Error(
			`${binary} failed (${result.status}): ${result.stderr?.toString()}`,
		);
	return result.stdout;
}
function ffmpeg(args) {
	return run(process.env.FFMPEG_PATH ?? "ffmpeg", [
		"-nostdin",
		"-hide_banner",
		"-loglevel",
		"error",
		...args,
	]);
}
function check(condition, message) {
	if (!condition) throw new Error(message);
}
function near(actual, expected, tolerance, label) {
	check(
		Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance + 1e-6,
		`${label}: expected ${expected} +/- ${tolerance}, got ${actual}`,
	);
}
function ratio(value) {
	const [numerator, denominator = 1] = String(value).split("/").map(Number);
	return numerator / denominator;
}
async function sha256(path) {
	return createHash("sha256")
		.update(await readFile(path))
		.digest("hex");
}

export async function generateMediaFixture({
	outputPath,
	evidencePath = `${outputPath}.evidence.json`,
}) {
	check(
		typeof outputPath === "string" && outputPath.length > 0,
		"outputPath is required",
	);
	const contract = await loadMediaContract();
	const { video, audio, segments } = contract;
	const args = ["-y"];
	for (const segment of segments) {
		const color = `0x${segment.rgb.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
		args.push(
			"-f",
			"lavfi",
			"-i",
			`color=c=${color}:s=${video.width}x${video.height}:r=${video.fps}:d=${segment.durationSeconds}`,
			"-f",
			"lavfi",
			"-i",
			`sine=frequency=${segment.frequencyHz}:sample_rate=${audio.sampleRate}:duration=${segment.durationSeconds}`,
		);
	}
	const inputs = segments
		.map((_, i) => `[${i * 2}:v:0][${i * 2 + 1}:a:0]`)
		.join("");
	args.push(
		"-filter_complex",
		`${inputs}concat=n=${segments.length}:v=1:a=1[joined][a];[joined]scale=in_color_matrix=${video.sourceInputColorMatrix}:out_color_matrix=${video.sourceColorMetadata.matrix}:in_range=tv:out_range=${video.sourceColorMetadata.range},setparams=range=limited:color_primaries=${video.sourceColorMetadata.primaries}:color_trc=${video.sourceColorMetadata.transfer}:colorspace=${video.sourceColorMetadata.matrix}[v]`,
		"-map",
		"[v]",
		"-map",
		"[a]",
		"-c:v",
		"libx264",
		"-preset",
		"fast",
		"-crf",
		"18",
		"-pix_fmt",
		"yuv420p",
		"-r",
		String(video.fps),
		"-c:a",
		"aac",
		"-b:a",
		"128k",
		"-colorspace",
		video.sourceColorMetadata.matrix,
		"-color_primaries",
		video.sourceColorMetadata.primaries,
		"-color_trc",
		video.sourceColorMetadata.transfer,
		"-color_range",
		video.sourceColorMetadata.range,
		"-ar",
		String(audio.sampleRate),
		"-ac",
		String(audio.channels),
		"-movflags",
		"+faststart",
		resolve(outputPath),
	);
	await mkdir(dirname(resolve(outputPath)), { recursive: true });
	ffmpeg(args);
	const evidence = {
		contractId: contract.id,
		file: resolve(outputPath),
		sha256: await sha256(outputPath),
		ffmpegVersion: run(process.env.FFMPEG_PATH ?? "ffmpeg", [
			"-nostdin",
			"-version",
		])
			.toString()
			.split(/\r?\n/)[0],
		sourceGeneration: { contract, arguments: args },
	};
	await mkdir(dirname(resolve(evidencePath)), { recursive: true });
	await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
	return evidence;
}

// Correlate decoded PCM against sinusoidal bases: a wrong frequency or silence
// cannot pass simply by having an AAC stream. Search is bounded by the contract.
function analyzeTone(pcm, sampleRate, centerSeconds, frequency, spec, channel) {
	const count = Math.round(spec.analysisWindowSeconds * sampleRate);
	const start = Math.round(centerSeconds * sampleRate - count / 2);
	check(
		start >= 0 && (start + count) * spec.channels * 4 <= pcm.length,
		`audio marker window channel ${channel} is missing`,
	);
	let energy = 0;
	const samples = new Float32Array(count);
	for (let i = 0; i < count; i++) {
		samples[i] = pcm.readFloatLE(((start + i) * spec.channels + channel) * 4);
		energy += samples[i] ** 2;
	}
	const rms = Math.sqrt(energy / count);
	check(
		Number.isFinite(rms) && rms >= spec.minimumRms,
		`audio RMS channel ${channel} at ${centerSeconds}s: ${rms}`,
	);
	let bestFraction = -1;
	let measuredHz = NaN;
	for (
		let hz = frequency - 2 * spec.frequencyToleranceHz;
		hz <= frequency + 2 * spec.frequencyToleranceHz;
		hz += 1
	) {
		let real = 0;
		let imaginary = 0;
		for (let i = 0; i < count; i++) {
			const phase = (2 * Math.PI * hz * i) / sampleRate;
			real += samples[i] * Math.cos(phase);
			imaginary += samples[i] * Math.sin(phase);
		}
		const fraction =
			(2 * (real * real + imaginary * imaginary)) / (count * energy);
		if (fraction > bestFraction) {
			bestFraction = fraction;
			measuredHz = hz;
		}
	}
	check(
		bestFraction >= spec.minimumToneEnergyFraction,
		`audio tone channel ${channel} at ${centerSeconds}s: expected ${frequency}Hz, energy fraction ${bestFraction}`,
	);
	near(
		measuredHz,
		frequency,
		spec.frequencyToleranceHz,
		`audio tone channel ${channel} at ${centerSeconds}s`,
	);
	return {
		channel,
		timeSeconds: centerSeconds,
		expectedHz: frequency,
		measuredHz,
		toneEnergyFraction: bestFraction,
		rms,
	};
}

export async function verifyMediaFile({
	inputPath,
	expectedWidth,
	expectedHeight,
	expectedAudioSampleRate,
}) {
	check(
		typeof inputPath === "string" && inputPath.length > 0,
		"inputPath is required",
	);
	const contract = await loadMediaContract();
	const { video, audio, segments } = contract;
	const width = expectedWidth ?? video.width;
	const height = expectedHeight ?? video.height;
	const sampleRate = expectedAudioSampleRate ?? audio.sampleRate;
	check(
		Number.isInteger(sampleRate) && sampleRate > 0,
		"expected audio sample rate must be a positive integer",
	);
	check(
		Number.isInteger(width) &&
			width > 0 &&
			Number.isInteger(height) &&
			height > 0,
		"expected dimensions must be positive integers",
	);
	const path = resolve(inputPath);
	const probe = JSON.parse(
		run(process.env.FFPROBE_PATH ?? "ffprobe", [
			"-v",
			"error",
			"-show_streams",
			"-show_format",
			"-of",
			"json",
			path,
		]).toString(),
	);
	const videos = probe.streams.filter(
		(stream) => stream.codec_type === "video",
	);
	const audios = probe.streams.filter(
		(stream) => stream.codec_type === "audio",
	);
	check(videos.length === 1, `expected one video stream, got ${videos.length}`);
	check(audios.length === 1, `expected one audio stream, got ${audios.length}`);
	const v = videos[0];
	const a = audios[0];
	check(
		v.codec_name === video.codec,
		`video codec: expected ${video.codec}, got ${v.codec_name}`,
	);
	check(
		a.codec_name === audio.codec,
		`audio codec: expected ${audio.codec}, got ${a.codec_name}`,
	);
	check(
		v.width === width && v.height === height,
		`video dimensions: expected ${width}x${height}, got ${v.width}x${v.height}`,
	);
	near(ratio(v.avg_frame_rate), video.fps, 0.001, "video fps");
	near(
		Number(v.duration),
		video.durationSeconds,
		1 / video.fps,
		"video duration",
	);
	near(
		Number(probe.format.duration),
		video.durationSeconds,
		1 / video.fps,
		"container duration",
	);
	near(
		Number(a.duration),
		video.durationSeconds,
		1 / video.fps,
		"audio duration",
	);
	check(
		Number(a.sample_rate) === sampleRate,
		`audio sample rate: expected ${sampleRate}, got ${a.sample_rate}`,
	);
	check(
		a.channels === audio.channels,
		`audio channels: expected ${audio.channels}, got ${a.channels}`,
	);
	const frames = JSON.parse(
		run(process.env.FFPROBE_PATH ?? "ffprobe", [
			"-v",
			"error",
			"-select_streams",
			"v:0",
			"-show_frames",
			"-show_entries",
			"frame=best_effort_timestamp_time",
			"-of",
			"json",
			path,
		]).toString(),
	).frames;
	check(
		frames.length === video.frameCount,
		`video frame count: expected ${video.frameCount}, got ${frames.length}`,
	);
	const pts = frames.map((frame) => Number(frame.best_effort_timestamp_time));
	for (let i = 0; i < pts.length; i++) {
		near(pts[i], i / video.fps, 0.001, `frame ${i} PTS`);
		if (i > 0)
			check(pts[i] > pts[i - 1], `frame ${i} PTS is not strictly ordered`);
	}
	const pcm = ffmpeg([
		"-i",
		path,
		"-map",
		"0:a:0",
		"-f",
		"f32le",
		"-c:a",
		"pcm_f32le",
		"pipe:1",
	]);
	near(
		pcm.length / 4 / audio.channels / sampleRate,
		video.durationSeconds,
		1 / video.fps,
		"decoded audio duration",
	);
	const colorSamples = [];
	const audioSamples = [];
	for (const segment of segments) {
		for (const offset of video.sampleOffsetsSeconds) {
			const timeSeconds = segment.startSeconds + offset;
			// Output seeking decodes from the beginning; crop only the center region,
			// then average independently of the application's rendering/readback path.
			const regionWidth = Math.max(
				2,
				Math.floor((width * video.centerRegionFraction) / 2) * 2,
			);
			const regionHeight = Math.max(
				2,
				Math.floor((height * video.centerRegionFraction) / 2) * 2,
			);
			const rgb = ffmpeg([
				"-i",
				path,
				"-ss",
				String(timeSeconds),
				"-map",
				"0:v:0",
				"-frames:v",
				"1",
				"-vf",
				`crop=${regionWidth}:${regionHeight}`,
				"-pix_fmt",
				"rgb24",
				"-f",
				"rawvideo",
				"pipe:1",
			]);
			check(
				rgb.length === regionWidth * regionHeight * 3,
				`RGB sample missing at ${timeSeconds}s`,
			);
			const mean = [0, 0, 0];
			for (let i = 0; i < rgb.length; i++) mean[i % 3] += rgb[i];
			for (let channel = 0; channel < 3; channel++) {
				mean[channel] /= regionWidth * regionHeight;
				near(
					mean[channel],
					segment.rgb[channel],
					video.rgbTolerance,
					`RGB channel ${channel} at ${timeSeconds}s`,
				);
			}
			colorSamples.push({
				timeSeconds,
				expectedRgb: segment.rgb,
				meanRgb: mean,
			});
			const channels = [];
			for (let channel = 0; channel < audio.channels; channel++) {
				channels.push(
					analyzeTone(
						pcm,
						sampleRate,
						timeSeconds,
						segment.frequencyHz,
						audio,
						channel,
					),
				);
			}
			audioSamples.push({
				timeSeconds,
				expectedHz: segment.frequencyHz,
				channels,
			});
		}
	}
	return {
		contractId: contract.id,
		file: path,
		sha256: await sha256(path),
		video: {
			codec: v.codec_name,
			width,
			height,
			fps: ratio(v.avg_frame_rate),
			durationSeconds: Number(v.duration),
			frameCount: frames.length,
			firstPts: pts[0],
			lastPts: pts.at(-1),
			colorMetadata: {
				matrix: v.color_space,
				primaries: v.color_primaries,
				transfer: v.color_transfer,
				range: v.color_range,
			},
		},
		audio: {
			codec: a.codec_name,
			sampleRate: Number(a.sample_rate),
			expectedSampleRate: sampleRate,
			channels: a.channels,
		},
		colorSamples,
		audioSamples,
	};
}

async function main() {
	const [command, ...args] = process.argv.slice(2);
	check(args.length % 2 === 0, "CLI options require values");
	const options = {};
	const allowed =
		command === "generate"
			? ["--output", "--evidence"]
			: [
					"--input",
					"--expected-width",
					"--expected-height",
					"--expected-audio-sample-rate",
					"--evidence",
				];
	for (let i = 0; i < args.length; i += 2) {
		check(
			allowed.includes(args[i]) && options[args[i]] === undefined,
			`unknown or duplicate option: ${args[i]}`,
		);
		options[args[i]] = args[i + 1];
	}
	let result;
	if (command === "generate") {
		result = await generateMediaFixture({
			outputPath: options["--output"],
			evidencePath: options["--evidence"],
		});
	} else if (command === "verify") {
		result = await verifyMediaFile({
			inputPath: options["--input"],
			expectedWidth:
				options["--expected-width"] === undefined
					? undefined
					: Number(options["--expected-width"]),
			expectedHeight:
				options["--expected-height"] === undefined
					? undefined
					: Number(options["--expected-height"]),
			expectedAudioSampleRate:
				options["--expected-audio-sample-rate"] === undefined
					? undefined
					: Number(options["--expected-audio-sample-rate"]),
		});
		if (options["--evidence"]) {
			await mkdir(dirname(resolve(options["--evidence"])), { recursive: true });
			await writeFile(
				options["--evidence"],
				`${JSON.stringify(result, null, 2)}\n`,
			);
		}
	} else {
		throw new Error(
			"Usage: node scripts/product-media.mjs generate --output fixture.mp4 [--evidence fixture.json] | verify --input export.mp4 [--expected-width 1920 --expected-height 1080] [--expected-audio-sample-rate 44100] [--evidence verification.json]",
		);
	}
	console.log(JSON.stringify(result, null, 2));
}
if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	main().catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
}
