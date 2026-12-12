import { expect, test } from "bun:test";
import type { Input } from "mediabunny";
import { initPipeline } from "../init-pipeline";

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
