import { describe, expect, test } from "bun:test";
import {
	FileChunkSink,
	createExportJobDestination,
	createStreamingExportDestination,
} from "./streaming-output";
import {
	clearWorkerExportPickedFileHandle,
	registerWorkerExportPickedFileHandle,
} from "./picked-export-handles";

interface MockWritable {
	write(chunk: { position: number; data: Uint8Array }): Promise<void>;
	close(): Promise<void>;
	abort(): Promise<void>;
}

function createMockFileHandle() {
	const written: Array<{ position: number; data: Uint8Array }> = [];
	let writableAborted = false;
	const handle: FileSystemFileHandle = {
		name: "project.mp4",
		kind: "file",
		createWritable: async () => {
			const writable: MockWritable = {
				write: async (chunk) => {
					written.push({ position: chunk.position, data: chunk.data });
				},
				close: async () => undefined,
				abort: async () => {
					writableAborted = true;
				},
			};
			return writable as unknown as FileSystemWritableFileStream;
		},
		getFile: async () =>
			new File([new Uint8Array([9, 9])], "project.mp4", {
				type: "video/mp4",
			}),
	} as unknown as FileSystemFileHandle;
	return { handle, written, getWritableAborted: () => writableAborted };
}

describe("FileChunkSink", () => {
	test("performs absolute-offset writes and tracks byte length", async () => {
		const { handle, written } = createMockFileHandle();
		const sink = new FileChunkSink(() => Promise.resolve(handle));
		await sink.start();

		await sink.write({
			type: "write",
			data: new Uint8Array([1, 2, 3]),
			position: 0,
		});
		// Header back-patch: mediabunny seeks back to position 0.
		await sink.write({
			type: "write",
			data: new Uint8Array([7]),
			position: 0,
		});
		await sink.write({
			type: "write",
			data: new Uint8Array([4, 5]),
			position: 8,
		});

		expect(written).toEqual([
			{ position: 0, data: new Uint8Array([1, 2, 3]) },
			{ position: 0, data: new Uint8Array([7]) },
			{ position: 8, data: new Uint8Array([4, 5]) },
		]);
		// Max end offset, not sum of chunk lengths.
		expect(sink.getByteLength()).toBe(10);
	});

	test("OPFS-style cleanup deletes the scratch file on abort", async () => {
		const { handle } = createMockFileHandle();
		let deleted = false;
		const sink = new FileChunkSink(() => Promise.resolve(handle), {
			deleteFile: async () => {
				deleted = true;
			},
		});
		await sink.start();
		await sink.abort();
		expect(deleted).toBe(true);
	});

	test("picked-file cleanup aborts the swap-based writable", async () => {
		const { handle, getWritableAborted } = createMockFileHandle();
		const sink = new FileChunkSink(() => Promise.resolve(handle), {
			discardWritesOnAbort: true,
		});
		await sink.start();
		await sink.abort();
		expect(getWritableAborted()).toBe(true);
	});

	test("rejects writes after close", async () => {
		const { handle } = createMockFileHandle();
		const sink = new FileChunkSink(() => Promise.resolve(handle));
		await sink.start();
		await sink.close();
		expect(
			sink.write({ type: "write", data: new Uint8Array([1]), position: 0 }),
		).rejects.toThrow("closed");
	});

	test("resolves the destination file lazily on start", async () => {
		let opened = 0;
		const { handle } = createMockFileHandle();
		const sink = new FileChunkSink(async () => {
			opened += 1;
			return handle;
		});
		expect(opened).toBe(0);
		await sink.start();
		expect(opened).toBe(1);
	});
});

describe("createStreamingExportDestination with a picked file", () => {
	test("streams into the user-picked handle without OPFS", async () => {
		// Picked-file destinations must not require navigator.storage.
		const originalNavigator = globalThis.navigator;
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: {},
		});
		try {
			const { handle, written } = createMockFileHandle();
			const destination = await createStreamingExportDestination({
				format: "mp4",
				projectName: "ignored",
				saveTarget: { filename: "chosen.mp4", handle },
			});

			const writer = destination.writable.getWriter();
			await writer.write({
				type: "write",
				data: new Uint8Array([1, 2, 3, 4]),
				position: 0,
			});
			await writer.close();

			expect(written.length).toBe(1);
			expect(destination.output.filename).toBe("chosen.mp4");
			expect(destination.output.mimeType).toBe("video/mp4");
		} finally {
			Object.defineProperty(globalThis, "navigator", {
				configurable: true,
				value: originalNavigator,
			});
		}
	});
	test("rejects path-string targets that require host support", () => {
		expect(
			createStreamingExportDestination({
				format: "mp4",
				projectName: "p",
				saveTarget: { filename: "out.mp4", handle: "C:/tmp/out.mp4" },
			}),
		).rejects.toThrow("host support");
	});

	test("falls back to OPFS when no save target is given", () => {
		// navigator.storage.getDirectory missing must surface as the explicit
		// OPFS requirement error, not a picker error.
		const originalNavigator = globalThis.navigator;
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: {},
		});
		const restore = () => {
			Object.defineProperty(globalThis, "navigator", {
				configurable: true,
				value: originalNavigator,
			});
		};
		const promise = createStreamingExportDestination({
			format: "mp4",
			projectName: "p",
		});
		return promise.then(
			() => {
				restore();
				throw new Error("expected OPFS rejection");
			},
			(error: unknown) => {
				restore();
				expect(String(error)).toContain("OPFS support");
			},
		);
	});
});

describe("createExportJobDestination (single-pass Worker export output)", () => {
	test("streams directly into target OPFS directory/key without an intermediate exports copy", async () => {
		const originalNavigator = globalThis.navigator;
		const openedDirs: string[] = [];
		const openedFiles: string[] = [];
		const removedEntries: string[] = [];
		const { handle, written } = createMockFileHandle();
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: {
				storage: {
					getDirectory: async () => ({
						getDirectoryHandle: async (name: string) => {
							openedDirs.push(name);
							return {
								getFileHandle: async (fileName: string) => {
									openedFiles.push(fileName);
									return handle;
								},
								removeEntry: async (fileName: string) => {
									removedEntries.push(fileName);
								},
							};
						},
					}),
				},
			},
		});
		try {
			const destination = await createExportJobDestination({
				jobId: "export-1",
				destination: {
					mediaId: "export-1",
					kind: "pool",
					locator: "project-abc/export-1.mp4",
					mimeType: "video/mp4",
				},
				format: "mp4",
			});
			const writer = destination.writable.getWriter();
			await writer.write({
				type: "write",
				data: new Uint8Array([10, 20, 30]),
				position: 0,
			});
			await writer.close();

			expect(openedDirs).toEqual(["project-abc"]);
			expect(openedFiles).toEqual(["export-1.mp4"]);
			expect(written).toEqual([
				{ position: 0, data: new Uint8Array([10, 20, 30]) },
			]);
			expect(destination.output.byteLength()).toBe(3);

			await destination.output.discard();
			expect(removedEntries).toEqual(["export-1.mp4"]);
		} finally {
			Object.defineProperty(globalThis, "navigator", {
				configurable: true,
				value: originalNavigator,
			});
		}
	});

	test("streams directly into a forwarded FileSystemFileHandle without requiring OPFS", async () => {
		const originalNavigator = globalThis.navigator;
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: {},
		});
		try {
			const { handle, written } = createMockFileHandle();
			registerWorkerExportPickedFileHandle("export-picked", handle);
			const destination = await createExportJobDestination({
				jobId: "export-picked",
				destination: {
					mediaId: "export-picked",
					kind: "pool",
					locator: "project-abc/export-picked.mp4",
					mimeType: "video/mp4",
				},
				format: "mp4",
			});
			const writer = destination.writable.getWriter();
			await writer.write({
				type: "write",
				data: new Uint8Array([5, 6, 7, 8]),
				position: 0,
			});
			await writer.close();
			expect(written).toEqual([
				{ position: 0, data: new Uint8Array([5, 6, 7, 8]) },
			]);
		} finally {
			clearWorkerExportPickedFileHandle("export-picked");
			Object.defineProperty(globalThis, "navigator", {
				configurable: true,
				value: originalNavigator,
			});
		}
	});
});
