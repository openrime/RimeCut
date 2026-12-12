import assert from "node:assert/strict";
import { afterAll, beforeAll, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	generateMediaFixture,
	verifyMediaFile,
	loadMediaContract,
} from "./product-media.mjs";

function ffmpeg(args) {
	const result = spawnSync(
		process.env.FFMPEG_PATH ?? "ffmpeg",
		["-nostdin", "-hide_banner", "-loglevel", "error", "-y", ...args],
		{ encoding: "utf8", shell: false, timeout: 120_000 },
	);
	assert.equal(result.status, 0, result.error?.message ?? result.stderr);
}

let fixtureDirectory;
let sourcePath;
let fixtureEvidence;

beforeAll(async () => {
	fixtureDirectory = await mkdtemp(join(tmpdir(), "product-media-"));
	sourcePath = join(fixtureDirectory, "fixture.mp4");
	fixtureEvidence = await generateMediaFixture({ outputPath: sourcePath });
});

afterAll(async () => {
	if (fixtureDirectory)
		await rm(fixtureDirectory, { recursive: true, force: true });
});

test("real fixture decodes against the fixed RGB, timing, and PCM contract", async () => {
	assert.match(fixtureEvidence.sha256, /^[a-f0-9]{64}$/);
	assert.match(fixtureEvidence.ffmpegVersion, /ffmpeg version/);
	assert.equal(
		JSON.parse(await readFile(`${sourcePath}.evidence.json`, "utf8")).sha256,
		fixtureEvidence.sha256,
	);
	const verified = await verifyMediaFile({ inputPath: sourcePath });
	assert.equal(verified.video.frameCount, 90);
	assert.equal(verified.colorSamples.length, 9);
	assert.equal(verified.audioSamples.length, 9);
	for (const sample of verified.audioSamples) {
		assert.deepEqual(
			sample.channels.map((channel) => channel.channel),
			[0, 1],
		);
	}
	assert.deepEqual(
		verified.video.colorMetadata,
		(await loadMediaContract()).video.sourceColorMetadata,
	);
});

test("explicit upscaled dimensions are checked, never inferred", async () => {
	const path = join(fixtureDirectory, "upscaled.mp4");
	ffmpeg([
		"-i",
		sourcePath,
		"-vf",
		"scale=640:360",
		"-c:v",
		"libx264",
		"-pix_fmt",
		"yuv420p",
		"-c:a",
		"copy",
		path,
	]);
	await assert.rejects(verifyMediaFile({ inputPath: path }), /dimensions/);
	await verifyMediaFile({
		inputPath: path,
		expectedWidth: 640,
		expectedHeight: 360,
	});
});

test("resampled audio requires an explicit expected sample rate", async () => {
	const path = join(fixtureDirectory, "resampled-44100.mp4");
	ffmpeg([
		"-i",
		sourcePath,
		"-c:v",
		"copy",
		"-c:a",
		"aac",
		"-ar",
		"44100",
		path,
	]);
	await assert.rejects(
		verifyMediaFile({ inputPath: path }),
		/audio sample rate/,
	);
	const evidence = await verifyMediaFile({
		inputPath: path,
		expectedAudioSampleRate: 44100,
	});
	assert.equal(evidence.audio.sampleRate, 44100);
	assert.equal(evidence.audio.expectedSampleRate, 44100);
	assert.equal(evidence.audioSamples.length, 9);
});

const corruptions = [
	[
		"wrong-colors",
		["-vf", "hue=s=0", "-c:v", "libx264", "-c:a", "copy"],
		/RGB/,
	],
	["wrong-order", ["-vf", "reverse", "-c:v", "libx264", "-c:a", "copy"], /RGB/],
	["missing-audio", ["-an", "-c:v", "copy"], /audio stream/],
	["wrong-duration", ["-t", "2", "-c", "copy"], /duration|frame count/],
	[
		"wrong-audio-marker-order",
		["-af", "areverse", "-c:v", "copy", "-c:a", "aac"],
		/audio tone/,
	],
	[
		"silent-audio",
		["-af", "volume=0", "-c:v", "copy", "-c:a", "aac"],
		/audio RMS/,
	],
	[
		"silent-right-channel",
		["-af", "pan=stereo|c0=c0|c1=0*c1", "-c:v", "copy", "-c:a", "aac"],
		/audio RMS channel 1/,
	],
];

for (const [name, args, error] of corruptions) {
	test(`rejects ${name} using real decoded content`, async () => {
		const path = join(fixtureDirectory, `${name}.mp4`);
		ffmpeg(["-i", sourcePath, ...args, path]);
		await assert.rejects(verifyMediaFile({ inputPath: path }), error);
	});
}
