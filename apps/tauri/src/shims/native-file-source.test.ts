import { expect, mock, test } from "bun:test";

const writeCalls: Uint8Array[] = [];
let writeError: Error | null = null;
const removedPaths: string[] = [];
let onWrite: (() => void) | undefined;

mock.module("@tauri-apps/plugin-fs", () => ({
	remove: async (path: string) => {
		removedPaths.push(path);
	},
	open: mock(async () => ({
		write: async (data: Uint8Array) => {
			if (writeError) throw writeError;
			writeCalls.push(data);
			onWrite?.();
			return data.byteLength;
		},
		close: async () => {},
	})),
}));
mock.module("@tauri-apps/api/path", () => ({
	tempDir: mock(async () => "/tmp/"),
}));

// Loaded after mock.module so the fs plugin binds to the mocks above; a
// hoisted static import would capture the real plugin-fs module.
const { writeToTemp } = await import("./native-file-source");

test("writes browser File sources to temp in bounded chunks", async () => {
	const chunkSize = 16 * 1024 * 1024;
	const file = new File(
		[
			new Uint8Array(chunkSize).fill(1),
			new Uint8Array(1024).fill(2),
		] as BlobPart[],
		"clip.mp4",
		{ type: "video/mp4" },
	);
	expect(file.size).toBe(chunkSize + 1024);

	const path = await writeToTemp(file);

	expect(path).toStartWith("/tmp/rimecut_media_");
	// No single write may approach the source size; every write is bounded.
	expect(
		writeCalls.every((call) => call.byteLength <= 16 * 1024 * 1024),
	).toBeTrue();
	const total = writeCalls.reduce((sum, call) => sum + call.byteLength, 0);
	expect(total).toBe(chunkSize + 1024);
	// Chunked writes preserve source order and content.
	expect(Array.from(writeCalls[0].slice(0, 4))).toEqual([1, 1, 1, 1]);
	expect(Array.from(writeCalls.at(-1)?.slice(-4) ?? [])).toEqual([2, 2, 2, 2]);
	// Exactly two chunks: one full slice plus the remainder.
	expect(writeCalls).toHaveLength(2);
});

test("single small file is written as one chunk", async () => {
	writeCalls.length = 0;
	const data = new Uint8Array([9, 8, 7]);
	await writeToTemp(new File([data], "small.mp4"));
	expect(writeCalls).toHaveLength(1);
	expect(Array.from(writeCalls[0])).toEqual([9, 8, 7]);
});

test("empty file is created without any writes", async () => {
	writeCalls.length = 0;
	await writeToTemp(new File([], "empty.mp4"));
	expect(writeCalls).toHaveLength(0);
});

test("background file staging yields between bounded blocks", async () => {
	writeCalls.length = 0;
	let checkpoints = 0;
	await writeToTemp(
		new File([new Uint8Array(2 * 1024 * 1024 + 1)], "background.mp4"),
		undefined,
		async () => {
			checkpoints++;
		},
	);
	expect(writeCalls.map((bytes) => bytes.length)).toEqual([
		1024 * 1024,
		1024 * 1024,
		1,
	]);
	expect(checkpoints).toBe(3);
});

test("propagates write failures after closing the handle", async () => {
	writeCalls.length = 0;
	writeError = new Error("disk full");
	const big = new Uint8Array(64 * 1024 * 1024).fill(3);
	await expect(writeToTemp(new File([big], "big.mp4"))).rejects.toThrow(
		"disk full",
	);
	// The write loop must surface the error, not swallow it into a partial
	// temp file that the native decoder would later open.
	writeError = null;
	expect(removedPaths.at(-1)).toEndWith("_big.mp4");
});

test("aborting a staged source stops before the next chunk and removes the partial file", async () => {
	writeCalls.length = 0;
	const abort = new AbortController();
	onWrite = () => abort.abort(new DOMException("source changed", "AbortError"));
	try {
		await expect(
			writeToTemp(
				new File([new Uint8Array(16 * 1024 * 1024 + 1)], "cancel.mp4"),
				abort.signal,
			),
		).rejects.toThrow("source changed");
		expect(writeCalls).toHaveLength(1);
		expect(removedPaths.at(-1)).toEndWith("_cancel.mp4");
	} finally {
		onWrite = undefined;
	}
});
