import { beforeEach, describe, expect, mock, test } from "bun:test";

const openedFiles: Array<{
	path: string;
	options: Record<string, unknown>;
	writes: Array<{ position: number; data: Uint8Array }>;
	closed: boolean;
}> = [];
let removedPaths: string[] = [];
const renameMock = mock(
	async (_source: string, _destination: string) => undefined,
);
const invokeCommandMock = mock(
	async (_cmd: string, _args?: unknown, _options?: unknown) => 0,
);
const invokeNativeMock = mock(
	async (_pluginId: string, _cmd: string, _payload?: unknown) => undefined,
);

mock.module("../tauri/commands", () => ({ invokeCommand: invokeCommandMock }));
mock.module("../tauri/native-plugin", () => ({
	invokeNative: invokeNativeMock,
}));

const openMock = mock(
	async (path: string, options: Record<string, unknown>) => {
		const entry = {
			path,
			options,
			writes: [] as Array<{ position: number; data: Uint8Array }>,
			closed: false,
		};
		openedFiles.push(entry);
		let position = 0;
		return {
			write: async (data: Uint8Array) => {
				entry.writes.push({ position, data });
				position += data.byteLength;
				return data.byteLength;
			},
			seek: async (offset: number) => {
				position = offset;
			},
			close: async () => {
				entry.closed = true;
			},
		};
	},
);

mock.module("@tauri-apps/plugin-fs", () => ({
	open: openMock,
	rename: renameMock,
	readFile: mock(async (path: string) => {
		const entry = openedFiles.find((f) => f.path === path);
		const size = entry?.writes.reduce(
			(total, w) => Math.max(total, w.position + w.data.byteLength),
			0,
		);
		return new Uint8Array(size ?? 0);
	}),
	remove: mock(async (path: string) => {
		removedPaths.push(path);
	}),
	stat: mock(async () => ({ isFile: true, size: 0 })),
	SeekMode: { Start: 0, Current: 1, End: 2 },
}));

const saveDialogPath = { value: null as string | null };
const saveExportDialogMock = mock(
	async (defaultName: string, _imageExtension?: string) =>
		saveDialogPath.value === null ? null : saveDialogPath.value || defaultName,
);
mock.module("../tauri/file-dialog", () => ({
	saveExportDialog: saveExportDialogMock,
}));

// Load after mock.module so these tests exercise the native fs/dialog boundary.
const {
	pickExportSaveTarget,
	writeExportBlob,
	isExportSaveTargetPickerSupported,
} = await import("./native-save-target");
const { createStreamingExportDestination } = await import(
	"./native-streaming-output"
);

beforeEach(() => {
	openedFiles.length = 0;
	removedPaths = [];
	renameMock.mockClear();
	invokeCommandMock.mockReset();
	invokeCommandMock.mockImplementation(async () => 0);
	invokeNativeMock.mockClear();
	saveExportDialogMock.mockClear();
});

describe("pickExportSaveTarget (Tauri)", () => {
	test("returns the picked path as a string handle", async () => {
		saveDialogPath.value = "C:/Users/me/Videos/project.mp4";
		const target = await pickExportSaveTarget({
			suggestedName: "project.mp4",
			extension: ".mp4",
			mimeType: "video/mp4",
		});
		expect(target).not.toBeNull();
		expect(target?.filename).toBe("project.mp4");
		if (typeof target?.handle !== "string") throw new Error("handle not path");
		expect(target.handle).toBe("C:/Users/me/Videos/project.mp4");
	});

	test("returns null when the dialog is cancelled", async () => {
		saveDialogPath.value = null;
		const target = await pickExportSaveTarget({
			suggestedName: "p.mp4",
			extension: ".mp4",
			mimeType: "video/mp4",
		});
		expect(target).toBeNull();
	});

	test("picker is always supported on the host", () => {
		expect(isExportSaveTargetPickerSupported()).toBe(true);
	});

	test("windows-style and posix basenames resolve", async () => {
		saveDialogPath.value = "D:/media\\my video.mp4";
		const target = await pickExportSaveTarget({
			suggestedName: "x.mp4",
			extension: ".mp4",
			mimeType: "video/mp4",
		});
		expect(target?.filename).toBe("my video.mp4");
	});
});

describe("PNG save target (Tauri)", () => {
	test("uses the native image picker and writes PNG bytes to Android content URIs", async () => {
		saveDialogPath.value = "content://media/images/frame.png";
		const target = await pickExportSaveTarget({
			suggestedName: "frame.png",
			extension: ".png",
			mimeType: "image/png",
		});
		expect(saveExportDialogMock).toHaveBeenCalledWith("frame.png", "png");
		expect(target?.filename).toBe("frame.png");
		if (!target) throw new Error("PNG save target was not selected");
		await writeExportBlob({
			target,
			blob: new Blob([new Uint8Array([137, 80, 78, 71])], {
				type: "image/png",
			}),
		});
		expect(openedFiles).toHaveLength(0);
		expect(invokeCommandMock).toHaveBeenCalledTimes(1);
		expect(invokeCommandMock).toHaveBeenCalledWith(
			"android_write_export_buffer",
			new Uint8Array([137, 80, 78, 71]),
			{
				headers: {
					"x-output-uri": "content://media/images/frame.png",
					"x-output-final": "1",
				},
			},
		);
	});

	test("streams multi-chunk Android content URI blobs and aborts on write failure", async () => {
		const chunkSize = 4 * 1024 * 1024;
		const first = new Uint8Array(chunkSize);
		first[0] = 0x12;
		const second = new Uint8Array(1024);
		second[0] = 0x34;
		const uri = "content://media/external/video/media/42";
		await writeExportBlob({
			target: { filename: "clip.mp4", handle: uri },
			blob: new Blob([first, second], { type: "video/mp4" }),
		});
		expect(invokeCommandMock).toHaveBeenCalledTimes(2);
		expect(invokeCommandMock.mock.calls[0]?.[0]).toBe(
			"android_write_export_buffer",
		);
		expect(
			(invokeCommandMock.mock.calls[0]?.[1] as Uint8Array).byteLength,
		).toBe(chunkSize);
		expect(invokeCommandMock.mock.calls[0]?.[2]).toEqual({
			headers: { "x-output-uri": uri, "x-output-final": "0" },
		});
		expect(
			(invokeCommandMock.mock.calls[1]?.[1] as Uint8Array).byteLength,
		).toBe(1024);
		expect(invokeCommandMock.mock.calls[1]?.[2]).toEqual({
			headers: { "x-output-uri": uri, "x-output-final": "1" },
		});

		invokeCommandMock.mockClear();
		const writeFailure = new Error("provider disk full");
		invokeCommandMock.mockImplementationOnce(async () => {
			throw writeFailure;
		});
		await expect(
			writeExportBlob({
				target: { filename: "clip.mp4", handle: uri },
				blob: new Blob([new Uint8Array([1, 2, 3])], { type: "video/mp4" }),
			}),
		).rejects.toBe(writeFailure);
		expect(invokeCommandMock).toHaveBeenCalledTimes(2);
		expect(invokeCommandMock.mock.calls[1]).toEqual([
			"android_write_export_buffer",
			new Uint8Array(0),
			{
				headers: {
					"x-output-uri": uri,
					"x-output-abort": "1",
				},
			},
		]);
	});

	test("returns null when the PNG dialog is cancelled", async () => {
		saveDialogPath.value = null;
		expect(
			await pickExportSaveTarget({
				suggestedName: "frame.png",
				extension: ".png",
				mimeType: "image/png",
			}),
		).toBeNull();
	});

	test("finishes partial PNG writes before closing the file", async () => {
		const writes: Uint8Array[] = [];
		const close = mock(async () => undefined);
		openMock.mockImplementationOnce(async () => ({
			write: async (data: Uint8Array) => {
				writes.push(new Uint8Array(data));
				return Math.min(2, data.byteLength);
			},
			seek: async () => undefined,
			close,
		}));
		await writeExportBlob({
			target: { filename: "frame.png", handle: "C:/images/frame.png" },
			blob: new Blob([new Uint8Array([1, 2, 3, 4, 5])]),
		});
		expect(writes).toEqual([
			new Uint8Array([1, 2, 3, 4, 5]),
			new Uint8Array([3, 4, 5]),
			new Uint8Array([5]),
		]);
		expect(close).toHaveBeenCalledTimes(1);
		expect(renameMock).toHaveBeenCalledTimes(1);
		expect(renameMock.mock.calls[0][1]).toBe("C:/images/frame.png");
	});

	test("rejects a stalled PNG write and closes the native file", async () => {
		const close = mock(async () => undefined);
		openMock.mockImplementationOnce(async () => ({
			write: async () => 0,
			seek: async () => undefined,
			close,
		}));
		await expect(
			writeExportBlob({
				target: { filename: "frame.png", handle: "C:/images/frame.png" },
				blob: new Blob(["png"]),
			}),
		).rejects.toThrow("no progress");
		expect(close).toHaveBeenCalledTimes(1);
		expect(renameMock).not.toHaveBeenCalled();
		expect(removedPaths).toHaveLength(1);
		expect(removedPaths[0]).toMatch(/^C:\/images\/frame\.png\..+\.tmp$/);
	});

	test("replaces a local PNG only after its sibling file has been written and closed", async () => {
		const path = "C:/images/existing.png";
		await writeExportBlob({
			target: { filename: "existing.png", handle: path },
			blob: new Blob(["complete png"]),
		});
		expect(openedFiles).toHaveLength(1);
		const temporary = openedFiles[0];
		expect(temporary.path).not.toBe(path);
		expect(temporary.options).toEqual({
			read: false,
			write: true,
			createNew: true,
		});
		expect(temporary.closed).toBe(true);
		expect(invokeCommandMock).toHaveBeenCalledWith("media_allow_path", {
			path: temporary.path,
		});
		expect(invokeCommandMock).toHaveBeenCalledWith("media_allow_path", {
			path,
		});
		expect(renameMock).toHaveBeenCalledWith(temporary.path, path);
		expect(removedPaths).toEqual([]);
	});

	test("failed replacement removes only the temporary PNG and preserves the target", async () => {
		const error = new Error("Target is locked");
		renameMock.mockRejectedValueOnce(error);
		const path = "C:/images/existing.png";
		await expect(
			writeExportBlob({
				target: { filename: "existing.png", handle: path },
				blob: new Blob(["complete png"]),
			}),
		).rejects.toBe(error);
		expect(openedFiles.every((file) => file.path !== path)).toBe(true);
		expect(removedPaths).toEqual([openedFiles[0].path]);
		expect(openedFiles[0].closed).toBe(true);
	});

	test("streams >2min MP4 export blobs (>128 MiB) in bounded chunks without hitting V8 Invalid array length", async () => {
		// Tauri 2's IPC JSON serializer converts nested Uint8Array fields in
		// `plugin:fs|write` ({ rid, data }) via `Array.from(data)`, which throws
		// `RangeError: Invalid array length` in Chromium/V8 past ~112–128 MiB.
		const v8FixedArrayMax = 112_813_858;
		const segmentSize = 4 * 1024 * 1024;
		const segmentCount = 35; // 140 MiB (~2+ min 1080p MP4)
		const firstSegment = new Uint8Array(segmentSize);
		firstSegment[0] = 0xaa;
		firstSegment[segmentSize - 1] = 0xbb;
		const middleSegment = new Uint8Array(segmentSize);
		const lastSegment = new Uint8Array(segmentSize);
		lastSegment[0] = 0xcc;
		lastSegment[segmentSize - 1] = 0xdd;
		const parts: BlobPart[] = [firstSegment];
		for (let i = 1; i < segmentCount - 1; i++) {
			parts.push(middleSegment);
		}
		parts.push(lastSegment);
		const blob = new Blob(parts, { type: "video/mp4" });
		let fullArrayBufferCalled = false;
		const originalArrayBuffer = blob.arrayBuffer.bind(blob);
		blob.arrayBuffer = async () => {
			fullArrayBufferCalled = true;
			return originalArrayBuffer();
		};

		let totalWritten = 0;
		let maxWriteChunk = 0;
		let firstByte = -1;
		let firstSegmentEndByte = -1;
		let lastSegmentStartByte = -1;
		let lastByte = -1;
		const close = mock(async () => undefined);
		openMock.mockImplementationOnce(async (filePath, options) => {
			const entry = {
				path: filePath,
				options,
				writes: [] as Array<{ position: number; data: Uint8Array }>,
				closed: false,
			};
			openedFiles.push(entry);
			return {
				write: async (data: Uint8Array) => {
					if (data.byteLength > v8FixedArrayMax) {
						throw new RangeError("Invalid array length");
					}
					maxWriteChunk = Math.max(maxWriteChunk, data.byteLength);
					if (totalWritten === 0 && data.byteLength > 0) {
						firstByte = data[0];
					}
					const startOffset = totalWritten;
					const endOffset = totalWritten + data.byteLength;
					const firstEndIndex = segmentSize - 1;
					if (firstEndIndex >= startOffset && firstEndIndex < endOffset) {
						firstSegmentEndByte = data[firstEndIndex - startOffset];
					}
					const lastStartIndex = (segmentCount - 1) * segmentSize;
					if (lastStartIndex >= startOffset && lastStartIndex < endOffset) {
						lastSegmentStartByte = data[lastStartIndex - startOffset];
					}
					if (data.byteLength > 0) {
						lastByte = data[data.byteLength - 1];
					}
					totalWritten = endOffset;
					return data.byteLength;
				},
				seek: async () => undefined,
				close: async () => {
					entry.closed = true;
					await close();
				},
			};
		});

		const path = "C:/Videos/long-export.mp4";
		await writeExportBlob({
			target: { filename: "long-export.mp4", handle: path },
			blob,
		});

		expect(fullArrayBufferCalled).toBe(false);
		expect(totalWritten).toBe(segmentSize * segmentCount);
		expect(maxWriteChunk).toBeLessThanOrEqual(4 * 1024 * 1024);
		expect(firstByte).toBe(0xaa);
		expect(firstSegmentEndByte).toBe(0xbb);
		expect(lastSegmentStartByte).toBe(0xcc);
		expect(lastByte).toBe(0xdd);
		expect(close).toHaveBeenCalledTimes(1);
		expect(renameMock).toHaveBeenCalledWith(openedFiles[0].path, path);
	});
});

describe("PathChunkSink destination (Tauri)", () => {
	test("opens the destination lazily with truncate", async () => {
		const destination = await createStreamingExportDestination({
			format: "mp4",
			projectName: "p",
			saveTarget: { filename: "out.mp4", handle: "C:/tmp/out.mp4" },
		});
		// Constructing the destination must not touch the file yet: with the
		// native codec backend the export pipeline owns the path.
		expect(openedFiles.length).toBe(0);

		const writer = destination.writable.getWriter();
		await writer.write({
			type: "write",
			data: new Uint8Array([1, 2, 3, 4]),
			position: 0,
		});
		expect(openedFiles.length).toBe(1);
		expect(openedFiles[0].options).toEqual({
			read: false,
			write: true,
			create: true,
			truncate: true,
		});
		await writer.close();
		expect(openedFiles[0].closed).toBe(true);
		expect(openedFiles[0].writes).toEqual([
			{ position: 0, data: new Uint8Array([1, 2, 3, 4]) },
		]);
	});

	test("seeks for absolute-offset header back-patches", async () => {
		const destination = await createStreamingExportDestination({
			format: "mp4",
			projectName: "p",
			saveTarget: { filename: "out.mp4", handle: "C:/tmp/out.mp4" },
		});
		const writer = destination.writable.getWriter();
		await writer.write({
			type: "write",
			data: new Uint8Array([1, 2, 3]),
			position: 0,
		});
		await writer.write({
			type: "write",
			data: new Uint8Array([9]),
			position: 0,
		});
		await writer.write({
			type: "write",
			data: new Uint8Array([4, 5]),
			position: 8,
		});
		await writer.close();

		// One handle, positioned writes; the sink seeks only when the offset
		// differs from the cursor.
		expect(openedFiles.length).toBe(1);
		expect(openedFiles[0].writes).toEqual([
			{ position: 0, data: new Uint8Array([1, 2, 3]) },
			{ position: 0, data: new Uint8Array([9]) },
			{ position: 8, data: new Uint8Array([4, 5]) },
		]);
		expect(destination.output.byteLength()).toBe(10);
	});

	test("discard removes the partial destination file", async () => {
		const destination = await createStreamingExportDestination({
			format: "mp4",
			projectName: "p",
			saveTarget: { filename: "out.mp4", handle: "C:/tmp/out.mp4" },
		});
		const writer = destination.writable.getWriter();
		await writer.write({
			type: "write",
			data: new Uint8Array([1]),
			position: 0,
		});
		await writer.abort();
		expect(removedPaths).toEqual(["C:/tmp/out.mp4"]);
		expect(openedFiles[0].closed).toBe(true);
	});

	test("splits oversized chunks and drains partial OS writes", async () => {
		const chunkLengths: number[] = [];
		const assembled = new Uint8Array(9 * 1024 * 1024);
		let cursor = 0;
		openMock.mockImplementationOnce(async () => ({
			write: async (data: Uint8Array) => {
				if (data.byteLength > 4 * 1024 * 1024) {
					throw new RangeError("Invalid array length");
				}
				chunkLengths.push(data.byteLength);
				// Simulate partial OS write on slices larger than 2 MiB.
				const count = Math.min(data.byteLength, 3 * 1024 * 1024);
				assembled.set(data.subarray(0, count), cursor);
				cursor += count;
				return count;
			},
			seek: async (offset: number) => {
				cursor = offset;
			},
			close: async () => undefined,
		}));

		const destination = await createStreamingExportDestination({
			format: "mp4",
			projectName: "p",
			saveTarget: { filename: "out.mp4", handle: "C:/tmp/out.mp4" },
		});
		const source = new Uint8Array(9 * 1024 * 1024);
		source[0] = 0x11;
		source[4 * 1024 * 1024] = 0x22;
		source[source.byteLength - 1] = 0x33;

		const writer = destination.writable.getWriter();
		await writer.write({ type: "write", data: source, position: 0 });
		await writer.close();

		expect(cursor).toBe(source.byteLength);
		expect(destination.output.byteLength()).toBe(source.byteLength);
		expect(chunkLengths.every((len) => len <= 4 * 1024 * 1024)).toBe(true);
		expect(assembled[0]).toBe(0x11);
		expect(assembled[4 * 1024 * 1024]).toBe(0x22);
		expect(assembled[assembled.byteLength - 1]).toBe(0x33);
	});
});

describe("ContentUriChunkSink destination (Tauri Android)", () => {
	test("streams positioned chunks and commits or aborts the Android content URI", async () => {
		const uri = "content://media/external/video/media/99";
		const destination = await createStreamingExportDestination({
			format: "mp4",
			projectName: "android-proj",
			saveTarget: { filename: "out.mp4", handle: uri },
		});
		const writer = destination.writable.getWriter();
		await writer.write({
			type: "write",
			data: new Uint8Array([1, 2, 3, 4]),
			position: 0,
		});
		await writer.write({
			type: "write",
			data: new Uint8Array([9, 8]),
			position: 0,
		});
		await writer.close();

		expect(destination.output.byteLength()).toBe(4);
		expect(invokeCommandMock.mock.calls).toEqual([
			[
				"android_write_export_buffer",
				new Uint8Array([1, 2, 3, 4]),
				{
					headers: {
						"x-output-uri": uri,
						"x-output-position": "0",
						"x-output-final": "0",
					},
				},
			],
			[
				"android_write_export_buffer",
				new Uint8Array([9, 8]),
				{
					headers: {
						"x-output-uri": uri,
						"x-output-position": "0",
						"x-output-final": "0",
					},
				},
			],
			[
				"android_write_export_buffer",
				new Uint8Array(0),
				{
					headers: {
						"x-output-uri": uri,
						"x-output-final": "1",
					},
				},
			],
		]);

		invokeCommandMock.mockClear();
		const aborted = await createStreamingExportDestination({
			format: "mp4",
			projectName: "android-proj",
			saveTarget: { filename: "aborted.mp4", handle: uri },
		});
		const abortWriter = aborted.writable.getWriter();
		await abortWriter.write({
			type: "write",
			data: new Uint8Array([7]),
			position: 0,
		});
		await abortWriter.abort();
		expect(invokeCommandMock.mock.calls.at(-1)).toEqual([
			"android_write_export_buffer",
			new Uint8Array(0),
			{
				headers: {
					"x-output-uri": uri,
					"x-output-abort": "1",
				},
			},
		]);
	});
});
