import { expect, spyOn, test } from "bun:test";
import {
	BlobSource,
	BufferTarget,
	EncodedPacket,
	EncodedVideoPacketSource,
	Input,
	Output,
	WebMOutputFormat,
} from "mediabunny";
import { verifyCodecTrackAdmission } from "@rimecut/api/shared";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";
import {
	readCodecTrackAdmission,
	validateCodecSource,
} from "./source-admission";

test.each([
	0, 0.01,
])("real metadata demux qualifies aligned stereo and rejects PTS drift %s", async (drift) => {
	const target = new BufferTarget();
	const output = new Output({ target, format: new WebMOutputFormat() });
	const tracks = [
		new EncodedVideoPacketSource("vp8"),
		new EncodedVideoPacketSource("vp8"),
	];
	for (const track of tracks) output.addVideoTrack(track);
	await output.start();
	for (let index = 0; index < 4; index++) {
		for (let eye = 0; eye < 2; eye++) {
			await tracks[eye].add(
				new EncodedPacket(
					new Uint8Array([0]),
					index === 0 ? "key" : "delta",
					index / 30 + (eye === 1 ? drift : 0),
					1 / 30,
				),
				index === 0
					? { decoderConfig: { codec: "vp8", codedWidth: 32, codedHeight: 16 } }
					: undefined,
			);
		}
	}
	await output.finalize();
	if (!target.buffer) throw new Error("Synthetic metadata container missing");
	const source = {
		kind: "file" as const,
		file: new File([target.buffer], "stereo.webm"),
	};
	if (drift === 0) await validateCodecSource(source, 2);
	else
		await expect(validateCodecSource(source, 2)).rejects.toThrow(
			"PAIRED_INVARIANT",
		);
});

test("metadata admission counts the full track and retains presentation-order head only", async () => {
	const summary = await readCodecTrackAdmission({
		async *packets(_start, _end, options) {
			expect(options?.metadataOnly).toBe(true);
			for (let index = 99; index >= 0; index--)
				yield new EncodedPacket(
					new Uint8Array(),
					index % 30 === 0 ? "key" : "delta",
					index / 30,
					1 / 30,
				);
		},
	});
	expect(summary.frameCount).toBe(100);
	expect(summary.head).toHaveLength(60);
	expect(summary.head[0].tsUs).toBe(0);
	expect(summary.head[59].tsUs).toBe(
		new EncodedPacket(new Uint8Array(), "delta", 59 / 30, 1 / 30)
			.microsecondTimestamp,
	);
	expect(verifyCodecTrackAdmission(summary, summary)).toBe("ok");
	expect(
		verifyCodecTrackAdmission(summary, { ...summary, frameCount: 103 }),
	).toBe("degraded");
	expect(verifyCodecTrackAdmission(summary, { ...summary, head: [] })).toBe(
		"degraded",
	);
	expect(
		verifyCodecTrackAdmission(summary, {
			...summary,
			head: summary.head.map((frame, i) =>
				i === 30 ? { ...frame, isKey: false } : frame,
			),
		}),
	).toBe("degraded");
});

test("mono does not open an input; rejected stereo disposes the authorized input", async () => {
	const source = { kind: "file" as const, file: new File([], "camera.mp4") };
	const create = spyOn(mediaInputSourceAdapter, "create").mockImplementation(
		(value) => {
			expect(value).toBe(source);
			return new BlobSource(source.file);
		},
	);
	const tracks = spyOn(Input.prototype, "getVideoTracks").mockResolvedValue([]);
	const dispose = spyOn(Input.prototype, "dispose");
	try {
		await validateCodecSource(source, 1);
		expect(create).not.toHaveBeenCalled();
		await expect(validateCodecSource(source, 2)).rejects.toThrow(
			"missing camera track",
		);
		expect(create).toHaveBeenCalledTimes(1);
		expect(dispose).toHaveBeenCalledTimes(1);
	} finally {
		create.mockRestore();
		tracks.mockRestore();
		dispose.mockRestore();
	}
});
