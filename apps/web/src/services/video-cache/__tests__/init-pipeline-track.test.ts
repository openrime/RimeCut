import { expect, test } from "bun:test";
import type { Input } from "mediabunny";
import { configureWebTrack, initPipeline } from "../init-pipeline";

test("the format's SDR override changes decode color without changing packet interpretation", () => {
	const description = new Uint8Array([1, 100]);
	const source: VideoDecoderConfig = {
		codec: "avc1.640033",
		description,
		colorSpace: { fullRange: false },
	};
	const full709 = {
		fullRange: true,
		matrix: "bt709",
		primaries: "bt709",
		transfer: "bt709",
	} as const;
	const configured = configureWebTrack(source, full709);
	expect(configured.colorSpace).toEqual(full709);
	expect(configured.description).toBe(description);
	expect(source.colorSpace?.fullRange).toBe(false);
	expect(configureWebTrack(source, undefined).colorSpace).toBe(
		source.colorSpace,
	);
	for (const transfer of ["pq", "hlg"]) {
		const hdrColorSpace: VideoColorSpaceInit = { fullRange: false };
		Reflect.set(hdrColorSpace, "transfer", transfer);
		expect(
			configureWebTrack({ ...source, colorSpace: hdrColorSpace }, full709)
				.colorSpace,
		).toBe(hdrColorSpace);
	}
});

test("a front-only analysis pipeline does not probe the rear decoder", async () => {
	let rearProbes = 0;
	const front = {
		codec: "front",
		canDecode: async () => true,
		getDecoderConfig: async () => null,
	};
	const rear = {
		codec: "rear",
		canDecode: async () => {
			rearProbes++;
			return true;
		},
	};
	const input = {
		getVideoTracks: async () => [front, rear],
	} as unknown as Input;

	await expect(initPipeline({ input, videoTrack: 0 })).rejects.toThrow(
		"No decoder config for track 0 (codec front)",
	);
	expect(rearProbes).toBe(0);
	await expect(initPipeline({ input })).rejects.toThrow(
		"No decoder config for track 0 (codec front)",
	);
	expect(rearProbes).toBe(1);
});
