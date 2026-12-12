import { expect, spyOn, test } from "bun:test";
import { ALL_FORMATS, BlobSource, Input, InputVideoTrack } from "mediabunny";
import { probeVideoRotation } from "../mediabunny";

test.each([
	90, 180, 270,
])("container rotation %i is probed without testing Web decode support", async (rotation) => {
	const bytes = new Uint8Array(
		await Bun.file(
			new URL(
				"../../../../../../tests/ui_automation/fixtures/test-video.mp4",
				import.meta.url,
			),
		).arrayBuffer(),
	);
	const view = new DataView(bytes.buffer);
	const matrices: Record<number, number[]> = {
		90: [0, 65536, 0, -65536, 0, 0, 0, 0, 1073741824],
		180: [-65536, 0, 0, 0, -65536, 0, 0, 0, 1073741824],
		270: [0, -65536, 0, 65536, 0, 0, 0, 0, 1073741824],
	};
	// Set the standard version-0 MP4 track-header display matrix, preserving samples.
	for (let i = 0; i < bytes.length - 80; i++) {
		if (String.fromCharCode(...bytes.subarray(i, i + 4)) !== "tkhd") continue;
		expect(bytes[i + 4]).toBe(0);
		matrices[rotation].forEach((value, n) => {
			view.setInt32(i + 44 + n * 4, value);
		});
	}
	const canDecode = spyOn(
		InputVideoTrack.prototype,
		"canDecode",
	).mockResolvedValue(false);
	try {
		expect(
			await probeVideoRotation({
				source: { kind: "file", file: new File([bytes], "rotated.mp4") },
			}),
		).toBe(rotation);
		expect(canDecode).not.toHaveBeenCalled();
	} finally {
		canDecode.mockRestore();
	}
});

test("native ordinal zero wins over a later primary track with a different matrix", async () => {
	const bytes = new Uint8Array(
		await Bun.file(
			new URL(
				"../../../../../../tests/ui_automation/fixtures/test-video.mp4",
				import.meta.url,
			),
		).arrayBuffer(),
	);
	const view = new DataView(bytes.buffer);
	function boxes(start: number, end: number) {
		const result: { offset: number; size: number; type: string }[] = [];
		for (let offset = start; offset < end; ) {
			const size = view.getUint32(offset);
			if (size < 8) throw new Error("Invalid fixture box");
			result.push({
				offset,
				size,
				type: String.fromCharCode(...bytes.subarray(offset + 4, offset + 8)),
			});
			offset += size;
		}
		return result;
	}
	function requireBox(start: number, end: number, type: string) {
		const box = boxes(start, end).find((box) => box.type === type);
		if (!box) throw new Error(`Missing fixture box: ${type}`);
		return box;
	}
	const moov = requireBox(0, bytes.length, "moov");
	const trak = requireBox(moov.offset + 8, moov.offset + moov.size, "trak");
	const tkhd = requireBox(trak.offset + 8, trak.offset + trak.size, "tkhd");
	// A real second video track sharing compressed sample data. moov is last, so
	// duplicating its trak leaves all original chunk offsets valid.
	expect(moov.offset + moov.size).toBe(bytes.length);
	expect(bytes[tkhd.offset + 8]).toBe(0);
	const second = bytes.slice(trak.offset, trak.offset + trak.size);
	const secondView = new DataView(second.buffer);
	const header = tkhd.offset - trak.offset;
	view.setUint32(tkhd.offset + 8, 0); // first track is not default
	secondView.setUint32(header + 8, 1); // second track is default
	secondView.setUint32(header + 20, 42); // distinct track ID
	[0, 65536, 0, -65536, 0, 0, 0, 0, 1073741824].forEach((n, i) => {
		view.setInt32(tkhd.offset + 48 + i * 4, n);
	});
	[0, -65536, 0, 65536, 0, 0, 0, 0, 1073741824].forEach((n, i) => {
		secondView.setInt32(header + 48 + i * 4, n);
	});
	const fixture = new Uint8Array(bytes.length + second.length);
	fixture.set(bytes);
	fixture.set(second, bytes.length);
	new DataView(fixture.buffer).setUint32(
		moov.offset,
		moov.size + second.length,
	);
	const file = new File([fixture], "multitrack-rotation.mp4");
	const input = new Input({
		source: new BlobSource(file),
		formats: ALL_FORMATS,
	});
	try {
		const tracks = await input.getVideoTracks();
		expect(tracks).toHaveLength(2);
		expect(tracks.map((track) => track.rotation)).toEqual([90, 270]);
		expect((await input.getPrimaryVideoTrack())?.rotation).toBe(270);
	} finally {
		input.dispose();
	}
	expect(await probeVideoRotation({ source: { kind: "file", file } })).toBe(90);
});
