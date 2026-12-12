import { afterEach, describe, expect, test } from "bun:test";
import { pickExportSaveTarget, writeExportBlob } from "./save-target";

interface PickerOptions {
	suggestedName?: string;
	types?: Array<{ description: string; accept: Record<string, string[]> }>;
}
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

afterEach(() => {
	if (originalWindow) {
		Object.defineProperty(globalThis, "window", originalWindow);
	} else {
		Reflect.deleteProperty(globalThis, "window");
	}
});

function pngFileHandle(
	overrides: Partial<FileSystemWritableFileStream> = {},
): FileSystemFileHandle {
	const writable = Object.assign(new WritableStream(), {
		write: async () => undefined,
		seek: async () => undefined,
		truncate: async () => undefined,
		...overrides,
	});
	const handle: FileSystemFileHandle = {
		kind: "file",
		name: "frame.png",
		isSameEntry: async (other) => other === handle,
		getFile: async () => new File([], "frame.png"),
		createWritable: async () => writable,
	};
	return handle;
}

describe("PNG save target", () => {
	test("passes PNG picker options and returns the selected handle", async () => {
		let options: PickerOptions | undefined;
		const handle = pngFileHandle();
		Object.defineProperty(globalThis, "window", {
			configurable: true,
			value: {
				showSaveFilePicker: async (value: PickerOptions) => {
					options = value;
					return handle;
				},
			},
		});

		const target = await pickExportSaveTarget({
			suggestedName: "frame.png",
			extension: ".png",
			mimeType: "image/png",
		});
		expect(target).toEqual({ filename: "frame.png", handle });
		expect(options).toEqual({
			suggestedName: "frame.png",
			types: [
				{
					description: "Image",
					accept: { "image/png": [".png"] },
				},
			],
		});
	});

	test("returns null when the picker is cancelled", async () => {
		Object.defineProperty(globalThis, "window", {
			configurable: true,
			value: {
				showSaveFilePicker: async () => {
					throw new DOMException("cancelled", "AbortError");
				},
			},
		});
		expect(
			await pickExportSaveTarget({
				suggestedName: "frame.png",
				extension: ".png",
				mimeType: "image/png",
			}),
		).toBeNull();
	});

	test("writes and closes the selected file", async () => {
		let written: Blob | undefined;
		let closed = false;
		const handle = pngFileHandle({
			write: async (value) => {
				if (value instanceof Blob) written = value;
			},
			close: async () => {
				closed = true;
			},
		});
		const blob = new Blob(["png"]);
		await writeExportBlob({
			target: { filename: "frame.png", handle },
			blob,
		});
		expect(written).toBe(blob);
		expect(closed).toBe(true);
	});

	test("aborts after a write failure and preserves the original error", async () => {
		const error = new Error("write failed");
		let aborted = false;
		const handle = pngFileHandle({
			write: async () => {
				throw error;
			},
			abort: async () => {
				aborted = true;
			},
		});
		await expect(
			writeExportBlob({
				target: { filename: "frame.png", handle },
				blob: new Blob(["png"]),
			}),
		).rejects.toBe(error);
		expect(aborted).toBe(true);
	});
});
