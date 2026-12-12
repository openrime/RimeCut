import { expect, spyOn, test } from "bun:test";
import { WindowedAudioMixer } from "../windowed-audio-mixer";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { sceneWithTracks, videoElement, mt } from "@/test-utils/factories";
import type { MediaAsset } from "../types";

class PcmBuffer implements AudioBuffer {
	readonly channels: Float32Array<ArrayBuffer>[];
	constructor(
		readonly numberOfChannels: number,
		readonly length: number,
		readonly sampleRate: number,
	) {
		this.channels = Array.from(
			{ length: numberOfChannels },
			() => new Float32Array(length),
		);
	}
	get duration() {
		return this.length / this.sampleRate;
	}
	getChannelData(channel: number) {
		return this.channels[channel];
	}
	copyToChannel(data: Float32Array<ArrayBuffer>, channel: number, offset = 0) {
		this.channels[channel].set(data, offset);
	}
	copyFromChannel(
		data: Float32Array<ArrayBuffer>,
		channel: number,
		offset = 0,
	) {
		data.set(this.channels[channel].subarray(offset, offset + data.length));
	}
}

test("a failed provider window is silent and later windows retain exact clip duration", async () => {
	const element = videoElement({
		id: "clip",
		mediaId: "asset",
		duration: mt(0.15),
		params: { volume: 0 },
	});
	const asset: MediaAsset = {
		id: "asset",
		name: "fixture.mp4",
		type: "video",
		size: 1,
		lastModified: 0,
		source: { kind: "file", file: new File([], "fixture.mp4") },
	};
	let windows = 0;
	const dispatch = spyOn(injectionDispatcher, "dispatch").mockImplementation(
		(point) =>
			point === "audio.source"
				? [
						{
							cacheKey: "range-fixture",
							async renderPrepared(range) {
								if (!range) throw new Error("Window required");
								if (++windows === 1)
									throw new Error("transient decode failure");
								const pcm = new PcmBuffer(
									2,
									Math.ceil(range.clipDuration * 48000),
									48000,
								);
								pcm.getChannelData(0).fill(0.25);
								pcm.getChannelData(1).fill(-0.25);
								return pcm;
							},
						},
					]
				: [],
	);
	const audioContext: Pick<AudioContext, "sampleRate" | "createBuffer"> = {
		sampleRate: 48000,
		createBuffer: (channels, length, rate) =>
			new PcmBuffer(channels, length, rate),
	};
	const mixer = await WindowedAudioMixer.create({
		tracks: sceneWithTracks({ mainElements: [element] }).tracks,
		mediaAssets: [asset],
		sampleRate: 48000,
		audioContext,
	});
	if (!mixer) throw new Error("Expected audible mixer");
	try {
		const outputs = [];
		for await (const buffer of mixer.windows(0.1)) outputs.push(buffer);
		expect(outputs.map((buffer) => buffer.length)).toEqual([4800, 2400]);
		expect(outputs[0].getChannelData(0).every((sample) => sample === 0)).toBe(
			true,
		);
		expect(outputs[1].getChannelData(0)[1200]).toBeCloseTo(0.25, 6);
		expect(outputs[1].getChannelData(1)[1200]).toBeCloseTo(-0.25, 6);
	} finally {
		mixer.dispose();
		dispatch.mockRestore();
	}
});

test("mixer renders the exact sample range requested by the export schedule", async () => {
	const element = videoElement({
		id: "clip-samples",
		mediaId: "asset-samples",
		duration: mt(1),
		params: { volume: 0 },
	});
	const asset: MediaAsset = {
		id: "asset-samples",
		name: "fixture.mp4",
		type: "video",
		size: 1,
		lastModified: 0,
		source: { kind: "file", file: new File([], "fixture.mp4") },
	};
	const audioContext: Pick<AudioContext, "sampleRate" | "createBuffer"> = {
		sampleRate: 48000,
		createBuffer: (channels, length, rate) =>
			new PcmBuffer(channels, length, rate),
	};
	const mixer = await WindowedAudioMixer.create({
		tracks: sceneWithTracks({ mainElements: [element] }).tracks,
		mediaAssets: [asset],
		sampleRate: 48000,
		audioContext,
	});
	if (!mixer) throw new Error("Expected audible mixer");
	try {
		const buffer = await mixer.renderSamples(17, 2399);
		expect(buffer.length).toBe(2399);
		expect(buffer.sampleRate).toBe(48000);
	} finally {
		mixer.dispose();
	}
});
