import { expect, test } from "bun:test";
import {
	initializeVideoFrameTimes,
	decodeVideoFrameTimes,
} from "@rimecut/media-telemetry";
import type { VideoFrameTimes } from "@rimecut/media-telemetry";
import type { MediaAsset } from "@/lib/media/types";
import { portableMediaMetadata } from "./portable-media-metadata";

test("legacy frame arrays become compact in both portable copies without mutating the asset", async () => {
	await initializeVideoFrameTimes();
	const times = Array.from({ length: 21_335 }, (_, i) => i * 33_333 + (i % 7));
	const asset: MediaAsset = {
		id: "clip",
		name: "clip.rimv",
		type: "video",
		videoCodec: "prores",
		size: 1,
		lastModified: 0,
		source: { kind: "native-path", path: "clip.rimv" },
		gyro: { videoFrameTimesUs: times },
	};
	const response = JSON.stringify({
		document: portableMediaMetadata(asset),
		resources: [portableMediaMetadata(asset)],
	});
	expect(JSON.parse(response).document.videoCodec).toBe("prores");
	expect(new TextEncoder().encode(response).length).toBeLessThan(200_000);
	for (const metadata of [
		JSON.parse(response).document,
		JSON.parse(response).resources[0],
	]) {
		expect(
			Array.from(
				decodeVideoFrameTimes(
					metadata.gyro.videoFrameTimesUs as VideoFrameTimes,
				),
			),
		).toEqual(times);
	}
	expect(
		(asset.gyro as { videoFrameTimesUs: number[] }).videoFrameTimesUs,
	).toBe(times);
});
