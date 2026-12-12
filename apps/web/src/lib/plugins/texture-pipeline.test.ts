import { expect, test } from "bun:test";
import { VideoCacheTexturePipeline } from "./texture-pipeline";

test("forwards exact-frame track selection to the cache", async () => {
	let received: number | undefined;
	const pipeline = new VideoCacheTexturePipeline({
		getCurrentFrame: () => null,
		getDualFrameAtSync: () => null,
		getExactFrameAt: async (args) => {
			received = args.videoTrack;
			return null;
		},
	});

	await pipeline.getExactFrame({
		mediaId: "clip",
		source: {} as never,
		timeSeconds: 1,
		videoTrack: 1,
	});

	expect(received).toBe(1);
});
