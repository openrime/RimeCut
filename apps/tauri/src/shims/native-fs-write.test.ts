import { describe, expect, test } from "bun:test";
import {
	NATIVE_FS_WRITE_CHUNK_BYTES,
	writeNativeFileBlob,
	writeNativeFileBytes,
} from "./native-fs-write";

describe("writeNativeFileBytes", () => {
	test("performs zero writes for an empty buffer", async () => {
		let calls = 0;
		await writeNativeFileBytes(
			{
				write: async () => {
					calls++;
					return 0;
				},
			},
			new Uint8Array(0),
		);
		expect(calls).toBe(0);
	});

	test("splits buffers larger than the IPC chunk cap and drains partial writes", async () => {
		const source = new Uint8Array(NATIVE_FS_WRITE_CHUNK_BYTES * 2 + 19);
		for (let i = 0; i < source.byteLength; i += 4096) {
			source[i] = (i / 4096) & 0xff;
		}
		source[source.byteLength - 1] = 0xef;

		const output = new Uint8Array(source.byteLength);
		let cursor = 0;
		const callLengths: number[] = [];

		await writeNativeFileBytes(
			{
				write: async (data) => {
					callLengths.push(data.byteLength);
					const written = Math.min(data.byteLength, 1_500_000);
					output.set(data.subarray(0, written), cursor);
					cursor += written;
					return written;
				},
			},
			source,
		);

		expect(cursor).toBe(source.byteLength);
		expect(
			callLengths.every((length) => length <= NATIVE_FS_WRITE_CHUNK_BYTES),
		).toBe(true);
		expect(output[0]).toBe(source[0]);
		expect(output[NATIVE_FS_WRITE_CHUNK_BYTES]).toBe(
			source[NATIVE_FS_WRITE_CHUNK_BYTES],
		);
		expect(output[source.byteLength - 1]).toBe(0xef);
	});

	test("rejects non-positive and over-reported write counts", async () => {
		await expect(
			writeNativeFileBytes({ write: async () => 0 }, new Uint8Array([1, 2, 3])),
		).rejects.toThrow("no progress");

		await expect(
			writeNativeFileBytes({ write: async () => 4 }, new Uint8Array([1, 2, 3])),
		).rejects.toThrow("exceeded requested slice length");
	});
});

describe("writeNativeFileBlob", () => {
	test("streams >128 MiB video export blobs without full arrayBuffer() materialization", async () => {
		const chunkCount = 35; // 140 MiB
		const segment = new Uint8Array(NATIVE_FS_WRITE_CHUNK_BYTES);
		segment[0] = 0x42;
		segment[segment.byteLength - 1] = 0x99;
		const parts: BlobPart[] = Array.from({ length: chunkCount }, () => segment);
		const blob = new Blob(parts, { type: "video/mp4" });
		blob.arrayBuffer = async () => {
			throw new Error("full blob.arrayBuffer() must not be called");
		};

		let totalBytes = 0;
		let maxChunk = 0;
		await writeNativeFileBlob(
			{
				write: async (data) => {
					if (data.byteLength > 112_813_858) {
						throw new RangeError("Invalid array length");
					}
					maxChunk = Math.max(maxChunk, data.byteLength);
					expect(data[0]).toBe(0x42);
					expect(data[data.byteLength - 1]).toBe(0x99);
					totalBytes += data.byteLength;
					return data.byteLength;
				},
			},
			blob,
		);

		expect(totalBytes).toBe(chunkCount * NATIVE_FS_WRITE_CHUNK_BYTES);
		expect(maxChunk).toBe(NATIVE_FS_WRITE_CHUNK_BYTES);
	});

	test("rejects truncated Blob slices instead of writing incomplete output", async () => {
		const fakeBlob = {
			size: 10,
			slice: () => new Blob([new Uint8Array([1, 2, 3])]),
		} as unknown as Blob;

		await expect(
			writeNativeFileBlob({ write: async (d) => d.byteLength }, fakeBlob),
		).rejects.toThrow("truncated");
	});
});
