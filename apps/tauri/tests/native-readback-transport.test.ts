import { expect, test } from "bun:test";
import { decodeFrameReadbacks } from "../src/shims/native-readback-transport";

import { readbackPacket } from "./readback-packet";

test("binary readbacks preserve UTF-8 ids, exact spans and large frame identity", () => {
	const packet = readbackPacket([
		{
			id: "灰度",
			frameIndex: 4294967297,
			width: 3,
			height: 1,
			bytes: [0, 128, 255],
		},
		{ id: "state", frameIndex: 8, bytes: [9, 7] },
	]);
	const result = decodeFrameReadbacks(packet);
	expect(result).toEqual([
		{
			id: "灰度",
			frameIndex: 4294967297,
			width: 3,
			height: 1,
			bytes: new Uint8Array([0, 128, 255]),
		},
		{ id: "state", frameIndex: 8, bytes: new Uint8Array([9, 7]) },
	]);
	expect(result[0].bytes.buffer).toBe(packet);
	expect(result[1].bytes.buffer).toBe(packet);
});

test("empty result needs no pixel payload", () => {
	expect(decodeFrameReadbacks(readbackPacket([]))).toEqual([]);
});

test("invalid and truncated packets fail before exposing spans", () => {
	expect(() => decodeFrameReadbacks(new ArrayBuffer(0))).toThrow("Invalid");
	const packet = readbackPacket([{ id: "x", frameIndex: 0, bytes: [1, 2] }]);
	expect(() =>
		decodeFrameReadbacks(packet.slice(0, packet.byteLength - 1)),
	).toThrow("span");
	const truncated = new Uint8Array(8);
	truncated.set([82, 67, 82, 49]);
	new DataView(truncated.buffer).setUint32(4, 100, true);
	expect(() => decodeFrameReadbacks(truncated.buffer)).toThrow("metadata");
});
