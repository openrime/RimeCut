import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
	ALL_FORMATS,
	BufferSource,
	EncodedPacketSink,
	Input,
} from "mediabunny";
import { KeyframeDecoder } from "./keyframe-decoder";

const originalDecoder = globalThis.VideoDecoder;
const originalFrame = globalThis.VideoFrame;
const originalChunk = globalThis.EncodedVideoChunk;
afterEach(() => {
	globalThis.VideoDecoder = originalDecoder;
	globalThis.VideoFrame = originalFrame;
	globalThis.EncodedVideoChunk = originalChunk;
});

test("filmstrip submits only sync packets and returns their real PTS across distant requests", async () => {
	const chunks: { type: string; timestamp: number }[] = [];
	let closed = 0;
	class Frame {
		format = "NV12";
		codedWidth = 320;
		codedHeight = 180;
		displayWidth = 320;
		displayHeight = 180;
		colorSpace = {
			primaries: "bt709",
			transfer: "bt709",
			matrix: "bt709",
			fullRange: false,
		};
		duration = 33333;
		constructor(public timestamp: number) {}
		close() {
			closed++;
		}
	}
	class Chunk {
		type: string;
		timestamp: number;
		constructor(init: EncodedVideoChunkInit) {
			this.type = init.type;
			this.timestamp = init.timestamp;
		}
	}
	class Decoder {
		state = "configured";
		constructor(private readonly init: VideoDecoderInit) {}
		configure() {}
		decode(chunk: EncodedVideoChunk) {
			chunks.push({ type: chunk.type, timestamp: chunk.timestamp });
			this.init.output(new Frame(chunk.timestamp) as VideoFrame);
		}
		async flush() {}
		close() {
			this.state = "closed";
		}
	}
	Object.defineProperty(globalThis, "VideoFrame", {
		value: Frame,
		writable: true,
		configurable: true,
	});
	Object.defineProperty(globalThis, "VideoDecoder", {
		value: Decoder,
		writable: true,
		configurable: true,
	});
	Object.defineProperty(globalThis, "EncodedVideoChunk", {
		value: Chunk,
		writable: true,
		configurable: true,
	});
	const input = new Input({
		source: new BufferSource(
			readFileSync(
				new URL(
					"../../../tests/ui_automation/fixtures/e2e_video_long.mp4",
					import.meta.url,
				),
			),
		),
		formats: ALL_FORMATS,
	});
	let reader: KeyframeDecoder | null = null;
	try {
		const track = await input.getPrimaryVideoTrack();
		if (!track) throw new Error("missing fixture track");
		reader = await KeyframeDecoder.tryCreate(track);
		if (!reader) throw new Error("missing keyframe reader");
		const packets = new EncodedPacketSink(track);
		for (const time of [0, 1.37, 4.91, 0.21]) {
			const expected =
				(await packets.getKeyPacket(time)) ??
				(await packets.getFirstKeyPacket());
			const before = chunks.length;
			const sample = await reader.sampleAt(time);
			expect(chunks.length - before).toBe(1);
			expect(chunks.at(-1)?.type).toBe("key");
			if (!expected) throw new Error("fixture has no sync picture");
			expect(sample?.timestamp).toBeCloseTo(expected.timestamp, 6);
			sample?.close();
		}
		expect(closed).toBe(4);
	} finally {
		reader?.dispose();
		input.dispose();
	}
});
