import { describe, expect, test } from "bun:test";
import {
	StreamingZipWriter,
	buildCentralRecord,
	buildDataDescriptor,
	buildEndOfCentralDirectory,
	finishCrc32,
	updateCrc32,
	ZIP64_THRESHOLD,
	type ZipByteSink,
} from "@/lib/templates/rimt-archive";

class CollectingSink implements ZipByteSink {
	readonly bytes: number[] = [];
	async write(chunk: Uint8Array): Promise<void> {
		for (const byte of chunk) this.bytes.push(byte);
	}
	toUint8Array(): Uint8Array {
		return new Uint8Array(this.bytes);
	}
}

function crc32(bytes: Uint8Array): number {
	return finishCrc32(updateCrc32(0xffffffff, bytes));
}

describe("crc32", () => {
	test("matches known vectors", () => {
		expect(crc32(new TextEncoder().encode(""))).toBe(0);
		expect(crc32(new TextEncoder().encode("a"))).toBe(0xe8b7be43);
		expect(crc32(new TextEncoder().encode("abc"))).toBe(0x352441c2);
		expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
	});

	test("is incremental and order-preserving (raw chain)", () => {
		const bytes = new TextEncoder().encode("123456789");
		const head = updateCrc32(0xffffffff, bytes.subarray(0, 4));
		const rest = updateCrc32(head, bytes.subarray(4));
		expect(finishCrc32(rest)).toBe(0xcbf43926);
	});
});

describe("buildDataDescriptor", () => {
	test("32-bit form writes crc and size", () => {
		const d = buildDataDescriptor(0x11223344, 1000);
		expect(d).toHaveLength(16);
		const view = new DataView(d.buffer);
		expect(view.getUint32(0, true)).toBe(0x08074b50);
		expect(view.getUint32(4, true)).toBe(0x11223344);
		expect(view.getUint32(8, true)).toBe(1000);
		expect(view.getUint32(12, true)).toBe(1000);
	});

	test("zip64 form at the threshold", () => {
		const d = buildDataDescriptor(1, ZIP64_THRESHOLD);
		expect(d).toHaveLength(24);
		const view = new DataView(d.buffer);
		expect(view.getBigUint64(8, true)).toBe(BigInt(ZIP64_THRESHOLD));
	});
});

describe("buildCentralRecord", () => {
	const nameBytes = new TextEncoder().encode("assets/x.mp4");

	test("classic layout keeps sizes inline", () => {
		const r = buildCentralRecord({
			nameBytes,
			crc32: 7,
			compressedSize: 42,
			uncompressedSize: 42,
			localHeaderOffset: 30,
		});
		expect(r).toHaveLength(46 + nameBytes.length);
		const view = new DataView(r.buffer);
		expect(view.getUint32(0, true)).toBe(0x02014b50);
		expect(view.getUint32(16, true)).toBe(7);
		expect(view.getUint32(20, true)).toBe(42);
		expect(view.getUint16(30, true)).toBe(0); // no extra field
	});

	test("zip64 layout moves overflow into extra field 0x0001", () => {
		const big = ZIP64_THRESHOLD + 1;
		const r = buildCentralRecord({
			nameBytes,
			crc32: 7,
			compressedSize: big,
			uncompressedSize: big,
			localHeaderOffset: big,
		});
		const view = new DataView(r.buffer);
		expect(r).toHaveLength(46 + 28 + nameBytes.length);
		expect(view.getUint32(20, true)).toBe(0xffffffff); // marker
		expect(view.getUint32(24, true)).toBe(0xffffffff);
		expect(view.getUint32(42, true)).toBe(0xffffffff);
		const extraAt = 46 + nameBytes.length;
		expect(view.getUint16(extraAt, true)).toBe(0x0001);
		expect(view.getUint16(extraAt + 2, true)).toBe(24);
		expect(view.getBigUint64(extraAt + 4, true)).toBe(BigInt(big));
		expect(view.getBigUint64(extraAt + 12, true)).toBe(BigInt(big));
		expect(view.getBigUint64(extraAt + 20, true)).toBe(BigInt(big));
	});
});

describe("buildEndOfCentralDirectory", () => {
	test("classic form under all thresholds", () => {
		const e = buildEndOfCentralDirectory({
			entryCount: 3,
			centralDirectorySize: 200,
			centralDirectoryOffset: 5000,
		});
		expect(e).toHaveLength(22);
		const view = new DataView(e.buffer);
		expect(view.getUint32(0, true)).toBe(0x06054b50);
		expect(view.getUint16(8, true)).toBe(3);
		expect(view.getUint32(12, true)).toBe(200);
		expect(view.getUint32(16, true)).toBe(5000);
	});

	test("zip64 form emits EOCD64 + locator + marked classic EOCD", () => {
		const e = buildEndOfCentralDirectory({
			entryCount: 1,
			centralDirectorySize: 200,
			centralDirectoryOffset: ZIP64_THRESHOLD + 10,
		});
		expect(e).toHaveLength(56 + 20 + 22);
		const view = new DataView(e.buffer);
		expect(view.getUint32(0, true)).toBe(0x06064b50);
		expect(view.getBigUint64(48, true)).toBe(BigInt(ZIP64_THRESHOLD + 10));
		expect(view.getUint32(56, true)).toBe(0x07064b50);
		expect(view.getBigUint64(64, true)).toBe(BigInt(ZIP64_THRESHOLD + 10));
		expect(view.getUint32(76, true)).toBe(0x06054b50);
		expect(view.getUint32(92, true)).toBe(0xffffffff);
	});
});

describe("StreamingZipWriter", () => {
	async function buildArchive(
		files: Array<[string, Uint8Array]>,
	): Promise<{ sink: CollectingSink; bytes: Uint8Array }> {
		const sink = new CollectingSink();
		const writer = new StreamingZipWriter(sink);
		for (const [name, data] of files) {
			await writer.writeBytes(name, data);
		}
		await writer.close();
		return { sink, bytes: sink.toUint8Array() };
	}

	test("emits a JSZip-loadable archive with intact entry bytes", async () => {
		const manifest = new TextEncoder().encode('{"ok":true}');
		const media = new Uint8Array(1024).fill(0xab);
		const { bytes } = await buildArchive([
			["manifest.json", manifest],
			["assets/m-1.mp4", media],
		]);

		const { default: JSZip } = await import("jszip");
		const zip = await JSZip.loadAsync(bytes);
		expect(zip.file("manifest.json")).toBeDefined();
		expect(zip.file("assets/m-1.mp4")).toBeDefined();
		const roundTrip = await zip.file("assets/m-1.mp4")!.async("uint8array");
		expect(Array.from(roundTrip)).toEqual(Array.from(media));
		const text = await zip.file("manifest.json")!.async("text");
		expect(text).toBe('{"ok":true}');
	});

	test("multi-chunk entries keep byte order", async () => {
		const sink = new CollectingSink();
		const writer = new StreamingZipWriter(sink);
		async function* chunks(): AsyncGenerator<Uint8Array> {
			yield new Uint8Array([1, 2, 3]);
			yield new Uint8Array([4]);
			yield new Uint8Array();
		}
		await writer.writeFile("data.bin", chunks());
		await writer.close();

		const { default: JSZip } = await import("jszip");
		const zip = await JSZip.loadAsync(sink.toUint8Array());
		const out = await zip.file("data.bin")!.async("uint8array");
		expect(Array.from(out)).toEqual([1, 2, 3, 4]);
	});
});
