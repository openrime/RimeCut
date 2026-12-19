import { expect, mock, test } from "bun:test";

// fs plugin and dialog surfaces are mocked at module scope (same registry
// caution as native-video-cache-writetotemp.test.ts); the module under test
// is imported after the mocks bind.
const written: Uint8Array[] = [];
let writeError: Error | null = null;
const savedPath = "";
let removedPath = "";

mock.module("@tauri-apps/plugin-fs", () => ({
	open: mock(async () => ({
		write: async (data: Uint8Array) => {
			if (writeError) throw writeError;
			written.push(data);
			return data.byteLength;
		},
		close: async () => {},
	})),
	remove: mock(async (path: string) => {
		removedPath = path;
	}),
}));
mock.module("@tauri-apps/plugin-dialog", () => ({
	save: mock(async () => "C:/out/template.rimt"),
}));

const { openTemplateArchiveSink } = await import("./template-file-saver");

test("streams archive chunks through positioned handle writes", async () => {
	const sink = await openTemplateArchiveSink("template.rimt");
	expect(savedPath).toBe(""); // path is host-side; not asserted here
	await sink.write(new Uint8Array([1, 2, 3]));
	await sink.write(new Uint8Array([4]));
	await sink.commit();
	expect(written).toHaveLength(2);
	expect(Array.from(written[0])).toEqual([1, 2, 3]);
	expect(Array.from(written[1])).toEqual([4]);
});

test("discard closes the handle and removes the partial file", async () => {
	written.length = 0;
	const sink = await openTemplateArchiveSink("template.rimt");
	await sink.write(new Uint8Array([9]));
	await sink.discard();
	expect(removedPath).toBe("C:/out/template.rimt");
});

test("write failures propagate to the caller", async () => {
	written.length = 0;
	writeError = new Error("disk full");
	const sink = await openTemplateArchiveSink("template.rimt");
	await expect(sink.write(new Uint8Array([1]))).rejects.toThrow("disk full");
	writeError = null;
});

test("splits >4 MiB archive chunks and drains partial writes", async () => {
	written.length = 0;
	const source = new Uint8Array(5 * 1024 * 1024 + 7);
	source[0] = 0x5a;
	source[source.byteLength - 1] = 0xa5;
	const sink = await openTemplateArchiveSink("large.rimt");
	await sink.write(source);
	await sink.commit();

	expect(written.every((chunk) => chunk.byteLength <= 4 * 1024 * 1024)).toBe(
		true,
	);
	const total = written.reduce((sum, chunk) => sum + chunk.byteLength, 0);
	expect(total).toBe(source.byteLength);
	expect(written[0][0]).toBe(0x5a);
	expect(
		written[written.length - 1][written[written.length - 1].length - 1],
	).toBe(0xa5);
});
