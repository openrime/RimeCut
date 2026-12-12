import { expect, test } from "bun:test";
import { renderRetimedBuffer } from "../audio-stretch";
import type { CurveRetimeConfig } from "@/lib/timeline";
import { mediaTime, TICKS_PER_SECOND } from "@/lib/wasm";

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
const context: Pick<BaseAudioContext, "sampleRate" | "createBuffer"> = {
	sampleRate: 48000,
	createBuffer: (channels: number, length: number, rate: number) =>
		new PcmBuffer(channels, length, rate),
};
const curve: CurveRetimeConfig = {
	mode: "curve",
	points: [
		{
			id: "a",
			sourceTime: mediaTime({ ticks: 0 }),
			rate: 1,
			segmentToNext: "step",
			tangentMode: "flat",
		},
		{
			id: "b",
			sourceTime: mediaTime({ ticks: 3 * TICKS_PER_SECOND }),
			rate: 2,
			segmentToNext: "step",
			tangentMode: "flat",
		},
	],
};
test("retimed audio locates transients after source trim", async () => {
	const source = new PcmBuffer(1, 6 * 48000, 48000);
	source.getChannelData(0)[4 * 48000] = 1;
	const output = await renderRetimedBuffer({
		audioContext: context,
		sourceBuffer: source as AudioBuffer,
		trimStart: 2,
		clipDuration: 2,
		retime: curve,
	});
	expect(output.getChannelData(0)[1.5 * 48000]).toBeCloseTo(1, 5);
	expect(output.getChannelData(0)[48000]).toBe(0);
});
test("pitch-preserved curve retains tone frequency in both speed regions", async () => {
	const source = new PcmBuffer(1, 6 * 48000, 48000);
	const data = source.getChannelData(0);
	for (let i = 0; i < data.length; i++)
		data[i] = Math.sin((2 * Math.PI * (i < 3 * 48000 ? 440 : 880) * i) / 48000);
	const output = await renderRetimedBuffer({
		audioContext: context,
		sourceBuffer: source as AudioBuffer,
		trimStart: 2,
		clipDuration: 2,
		retime: curve,
		maintainPitch: true,
	});
	for (const start of [0.3, 1.3]) {
		const pcm = output.getChannelData(0);
		let crossings = 0;
		const first = Math.floor(start * 48000);
		const end = first + 19200;
		for (let i = first + 1; i < end; i++)
			if (pcm[i - 1] <= 0 && pcm[i] > 0) crossings++;
		const frequency = start < 1 ? 440 : 880;
		expect(crossings / 0.4).toBeGreaterThan(frequency - 15);
		expect(crossings / 0.4).toBeLessThan(frequency + 15);
	}
	expect(output.duration).toBe(2);
});

test("windowed retime keeps clip origin and decoded buffer source offset", async () => {
	const source = new PcmBuffer(1, 4 * 48000, 48000);
	source.getChannelData(0)[2 * 48000] = 1;
	const output = await renderRetimedBuffer({
		audioContext: context,
		sourceBuffer: source as AudioBuffer,
		trimStart: 2,
		clipDuration: 1,
		clipStart: 1,
		sourceBufferStart: 2,
		retime: curve,
	});
	expect(output.getChannelData(0)[24000]).toBeCloseTo(1, 5);
	expect(output.getChannelData(0)[0]).toBe(0);
});
