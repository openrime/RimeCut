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
const allowPathMock = mock(async () => undefined);

mock.module("../tauri/commands", () => ({ invokeCommand: allowPathMock }));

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
	allowPathMock.mockClear();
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
	test("uses the native image picker and writes PNG bytes", async () => {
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
		expect(openedFiles[0].path).toBe("content://media/images/frame.png");
		expect(openedFiles[0].writes[0].data).toEqual(
			new Uint8Array([137, 80, 78, 71]),
		);
		expect(openedFiles[0].closed).toBe(true);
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
});
