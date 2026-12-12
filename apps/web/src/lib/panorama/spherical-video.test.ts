import { expect, test } from "bun:test";
import { hasEquirectangularVideoMetadata } from "./spherical-video";

const text = new TextEncoder();

function box(kind: string, ...parts: Uint8Array[]) {
	const bytes = new Uint8Array(
		8 + parts.reduce((size, part) => size + part.length, 0),
	);
	new DataView(bytes.buffer).setUint32(0, bytes.length);
	bytes.set(text.encode(kind), 4);
	let offset = 8;
	for (const part of parts) {
		bytes.set(part, offset);
		offset += part.length;
	}
	return bytes;
}

function movie(projection: Uint8Array) {
	const handler = box("hdlr", new Uint8Array(8), text.encode("vide"));
	const entry = box("hvc1", new Uint8Array(78), projection);
	const description = box("stsd", Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 1), entry);
	const mediaInfo = box("minf", box("stbl", description));
	return box("moov", box("trak", box("mdia", handler, mediaInfo)));
}

test("confirms a tail movie box with spherical metadata and ignores tags in media payload", async () => {
	const spherical = box("sv3d", box("proj", box("equi", new Uint8Array(20))));
	const tagged = new File(
		[box("mdat", new Uint8Array(256)), movie(spherical)],
		"erp.mp4",
	);
	const untagged = new File(
		[box("mdat", spherical), movie(new Uint8Array())],
		"flat.mp4",
	);

	expect(
		await hasEquirectangularVideoMetadata({ kind: "file", file: tagged }),
	).toBe(true);
	expect(
		await hasEquirectangularVideoMetadata({ kind: "file", file: untagged }),
	).toBe(false);
});
