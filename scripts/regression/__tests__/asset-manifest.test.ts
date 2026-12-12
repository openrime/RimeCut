import { describe, expect, test } from "bun:test";
import path from "node:path";
import {
	compareAssetProbe,
	normalizeFfprobeJson,
	parseAssetManifest,
	resolveFixtureAssetPath,
	type AssetProbeSnapshot,
} from "../asset-manifest";

const validManifest = JSON.stringify({
	version: 1,
	fixtureRootEnv: "RIMECUT_FIXTURE_ROOT",
	assets: [
		{
			id: "panorama-insta-x5-dual-hevc",
			file: "insta_x5_sample.insv",
			sha256: "a".repeat(64),
			sizeBytes: 607_965_492,
			purposes: ["panorama.direct", "panorama.adaptive", "dual-track-sync"],
			expectedProbe: {
				formatName: "mov,mp4,m4a,3gp,3g2,mj2",
				durationSeconds: 24.44,
				streams: [
					{
						index: 0,
						codecType: "video",
						codecName: "hevc",
						width: 3840,
						height: 3840,
						frameRate: "25/1",
						frameCount: 611,
					},
				],
			},
		},
	],
});

describe("parseAssetManifest", () => {
	test("accepts a content-addressed fixture manifest", () => {
		const manifest = parseAssetManifest(validManifest);
		expect(manifest.assets[0]?.id).toBe("panorama-insta-x5-dual-hevc");
		expect(manifest.assets[0]?.expectedProbe.streams[0]?.frameCount).toBe(611);
	});

	test("rejects absolute and parent-traversing asset paths", () => {
		for (const file of ["C:/fixtures/input.insv", "../input.insv"]) {
			const input = JSON.parse(validManifest);
			input.assets[0].file = file;
			expect(() => parseAssetManifest(JSON.stringify(input))).toThrow(
				"fixture-relative path",
			);
		}
	});
});

describe("resolveFixtureAssetPath", () => {
	test("resolves an asset under the configured fixture root", () => {
		const fixtureRoot = path.resolve("fixture-assets");
		expect(resolveFixtureAssetPath(fixtureRoot, "insta_x5_sample.insv")).toBe(
			path.join(fixtureRoot, "insta_x5_sample.insv").replaceAll("\\", "/"),
		);
	});
});

describe("compareAssetProbe", () => {
	test("accepts matching format and stream metadata", () => {
		const expected = parseAssetManifest(validManifest).assets[0]?.expectedProbe;
		if (!expected) throw new Error("fixture expected probe is required");
		const actual: AssetProbeSnapshot = {
			formatName: expected.formatName,
			durationSeconds: expected.durationSeconds,
			streams: expected.streams,
		};
		expect(compareAssetProbe(expected, actual)).toEqual([]);
	});

	test("reports a stream metadata mismatch with its field path", () => {
		const expected = parseAssetManifest(validManifest).assets[0]?.expectedProbe;
		if (!expected) throw new Error("fixture expected probe is required");
		const [stream] = expected.streams;
		if (!stream) throw new Error("fixture expected stream is required");
		const actual: AssetProbeSnapshot = {
			...expected,
			streams: [{ ...stream, frameCount: 610 }],
		};
		expect(compareAssetProbe(expected, actual)).toEqual([
			"streams[0].frameCount: expected 611, got 610",
		]);
	});
});

describe("normalizeFfprobeJson", () => {
	test("normalizes ffprobe string fields into the manifest shape", () => {
		expect(
			normalizeFfprobeJson({
				format: {
					format_name: "mov,mp4,m4a,3gp,3g2,mj2",
					duration: "24.440000",
				},
				streams: [
					{
						index: 0,
						codec_type: "video",
						codec_name: "hevc",
						width: 3840,
						height: 3840,
						avg_frame_rate: "25/1",
						nb_frames: "611",
					},
				],
			}),
		).toEqual({
			formatName: "mov,mp4,m4a,3gp,3g2,mj2",
			durationSeconds: 24.44,
			streams: [
				{
					index: 0,
					codecType: "video",
					codecName: "hevc",
					width: 3840,
					height: 3840,
					frameRate: "25/1",
					frameCount: 611,
				},
			],
		});
	});
});

describe("normalizeFfprobeJson optional fields", () => {
	test("keeps data streams when codec and frame count are absent", () => {
		expect(
			normalizeFfprobeJson({
				format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "1" },
				streams: [
					{
						index: 1,
						codec_type: "data",
						codec_tag_string: "gpmd",
						avg_frame_rate: "0/0",
					},
				],
			}),
		).toEqual({
			formatName: "mov,mp4,m4a,3gp,3g2,mj2",
			durationSeconds: 1,
			streams: [
				{
					index: 1,
					codecType: "data",
					frameRate: "0/0",
				},
			],
		});
	});
});

test("does not compare omitted optional stream fields", () => {
	const expected = {
		formatName: "mov",
		durationSeconds: 1,
		streams: [
			{
				index: 0,
				codecType: "data",
				frameRate: "0/0",
			},
		],
	};
	const actual = {
		...expected,
		streams: [{ ...expected.streams[0], codecName: "gpmd", frameCount: 15 }],
	};
	expect(compareAssetProbe(expected, actual)).toEqual([]);
});
