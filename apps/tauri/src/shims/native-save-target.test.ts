import { beforeEach, describe, expect, mock, test } from "bun:test";
import { setWorkerNativeBinaryInvoke } from "@/lib/headless/worker-native-binary";

interface SinkBufferState {
	path: string;
	bytes: Uint8Array;
	byteLength: number;
	committed: boolean;
	aborted: boolean;
}

const activeSinks = new Map<string, SinkBufferState>();
const committedFiles = new Map<string, Uint8Array>();
let removedPaths: string[] = [];

function handleBinaryFileWrite(
	rawChunk: unknown,
	options?: { headers?: Record<string, string> },
): number {
	const headers = options?.headers ?? {};
	const encodedPath = headers["x-output-path"];
	if (!encodedPath) throw new Error("missing x-output-path");
	const path = decodeURIComponent(encodedPath);
	const sinkId = headers["x-output-sink-id"]
		? decodeURIComponent(headers["x-output-sink-id"])
		: path;
	if (headers["x-output-abort"] === "1") {
		const entry = activeSinks.get(sinkId);
		if (entry) {
			entry.aborted = true;
			activeSinks.delete(sinkId);
		}
		return 0;
	}
	const chunk = rawChunk instanceof Uint8Array ? rawChunk : new Uint8Array(0);
	let state = activeSinks.get(sinkId);
	if (!state) {
		state = {
			path,
			bytes: new Uint8Array(0),
			byteLength: 0,
			committed: false,
			aborted: false,
		};
		activeSinks.set(sinkId, state);
	}
	const isFinal = headers["x-output-final"] !== "0";
	const posHeader = headers["x-output-position"];
	const position =
		posHeader !== undefined ? Number(posHeader) : state.byteLength;
	if (chunk.byteLength > 0) {
		const end = position + chunk.byteLength;
		if (end > state.bytes.byteLength) {
			const nextCapacity = Math.max(end, state.bytes.byteLength * 2, 4096);
			const grown = new Uint8Array(nextCapacity);
			grown.set(state.bytes.subarray(0, state.byteLength));
			state.bytes = grown;
		}
		state.bytes.set(chunk, position);
		if (end > state.byteLength) {
			state.byteLength = end;
		}
	}
	if (isFinal) {
		if (state.byteLength === 0) {
			activeSinks.delete(sinkId);
			throw new Error("export sink contains no finalized media bytes");
		}
		state.committed = true;
		committedFiles.set(path, state.bytes.slice(0, state.byteLength));
		activeSinks.delete(sinkId);
	}
	return state.byteLength;
}

const invokeCommandMock = mock(
	async (cmd: string, args?: unknown, options?: unknown): Promise<unknown> => {
		if (cmd === "export_write_file_buffer") {
			return handleBinaryFileWrite(
				args,
				options as { headers?: Record<string, string> } | undefined,
			);
		}
		if (cmd === "headless_prepare_export_stage_path") {
			const req = args as { jobId: string; extension: string };
			return `C:/AppData/pool/deliver/${req.jobId}.${req.extension}`;
		}
		if (cmd === "media_source_size") {
			const path = (args as { path: string }).path;
			return committedFiles.get(path)?.byteLength ?? 0;
		}
		if (cmd === "media_read_range") {
			const req = args as { path: string; start: number; end: number };
			const file = committedFiles.get(req.path) ?? new Uint8Array(0);
			return file.slice(req.start, req.end).buffer;
		}
		if (cmd === "headless_deliver_staged_export") {
			const req = args as {
				stagePath: string;
				mode: string;
				destination?: string;
				suggestedFilename?: string;
			};
			const staged = committedFiles.get(req.stagePath);
			if (!staged) throw new Error("missing staged file");
			committedFiles.delete(req.stagePath);
			const destination =
				req.destination ??
				`C:/Users/me/Downloads/${req.suggestedFilename ?? "export.mp4"}`;
			committedFiles.set(destination, staged);
			return { destination, byteLength: staged.byteLength };
		}
		if (cmd === "headless_discard_staged_export") {
			const req = args as { stagePath: string };
			committedFiles.delete(req.stagePath);
			removedPaths.push(req.stagePath);
			return undefined;
		}
		return 0;
	},
);

const invokeNativeMock = mock(
	async (_pluginId: string, _cmd: string, _payload?: unknown) => undefined,
);

mock.module("../tauri/commands", () => ({ invokeCommand: invokeCommandMock }));
mock.module("../tauri/native-plugin", () => ({
	invokeNative: invokeNativeMock,
}));

mock.module("@tauri-apps/plugin-fs", () => ({
	remove: mock(async (path: string) => {
		removedPaths.push(path);
		committedFiles.delete(path);
	}),
}));

const saveDialogPath = { value: null as string | null };
const saveExportDialogMock = mock(
	async (defaultName: string, _imageExtension?: string) =>
		saveDialogPath.value === null ? null : saveDialogPath.value || defaultName,
);
mock.module("../tauri/file-dialog", () => ({
	saveExportDialog: saveExportDialogMock,
}));

const {
	pickExportSaveTarget,
	writeExportBlob,
	isExportSaveTargetPickerSupported,
} = await import("./native-save-target");
const {
	createExportJobDestination,
	createStreamingExportDestination,
	downloadStreamingExport,
	prepareRendererExportTarget,
} = await import("./native-streaming-output");

beforeEach(() => {
	activeSinks.clear();
	committedFiles.clear();
	removedPaths = [];
	setWorkerNativeBinaryInvoke(null);
	invokeCommandMock.mockClear();
	invokeNativeMock.mockClear();
	saveExportDialogMock.mockClear();
	(globalThis as { window?: unknown }).window = {};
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

describe("Binary atomic export writer (Tauri)", () => {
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

	test("replaces a local file atomically via raw binary export_write_file_buffer and preserves target on abort", async () => {
		const path = "C:/images/中文目录/existing.png";
		committedFiles.set(path, new Uint8Array([9, 9, 9]));

		const writeFailure = new Error("disk write failed");
		invokeCommandMock.mockImplementationOnce(async () => {
			throw writeFailure;
		});
		await expect(
			writeExportBlob({
				target: { filename: "existing.png", handle: path },
				blob: new Blob([new Uint8Array([1, 2, 3])]),
			}),
		).rejects.toBe(writeFailure);
		// Pre-existing file remains untouched and abort was sent.
		expect(committedFiles.get(path)).toEqual(new Uint8Array([9, 9, 9]));
		expect(invokeCommandMock.mock.calls.at(-1)?.[0]).toBe(
			"export_write_file_buffer",
		);
		expect(
			(
				invokeCommandMock.mock.calls.at(-1)?.[2] as {
					headers?: Record<string, string>;
				}
			)?.headers?.["x-output-abort"],
		).toBe("1");

		await writeExportBlob({
			target: { filename: "existing.png", handle: path },
			blob: new Blob([new Uint8Array([7, 8, 9, 10])]),
		});
		expect(committedFiles.get(path)).toEqual(new Uint8Array([7, 8, 9, 10]));
	});

	test("streams >2min MP4 export blobs (>128 MiB) as bounded raw binary chunks without full arrayBuffer()", async () => {
		const segmentSize = 4 * 1024 * 1024;
		const segmentCount = 35; // 140 MiB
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

		const path = "C:/Videos/long-export.mp4";
		await writeExportBlob({
			target: { filename: "long-export.mp4", handle: path },
			blob,
		});

		expect(fullArrayBufferCalled).toBe(false);
		const committed = committedFiles.get(path);
		expect(committed?.byteLength).toBe(segmentSize * segmentCount);
		expect(committed?.[0]).toBe(0xaa);
		expect(committed?.[segmentSize - 1]).toBe(0xbb);
		expect(committed?.[(segmentCount - 1) * segmentSize]).toBe(0xcc);
		expect(committed?.[committed.byteLength - 1]).toBe(0xdd);
		expect(
			invokeCommandMock.mock.calls.every(
				([cmd, chunk]) =>
					cmd === "export_write_file_buffer" &&
					chunk instanceof Uint8Array &&
					chunk.byteLength <= 4 * 1024 * 1024,
			),
		).toBe(true);
	});
});

describe("PathChunkSink & shared WebCodecs/Native Tauri delivery", () => {
	test("opens lazily, back-patches MP4 headers at offset 0, and commits atomically on close", async () => {
		const path = "C:/tmp/out.mp4";
		const destination = await createStreamingExportDestination({
			format: "mp4",
			projectName: "p",
			saveTarget: { filename: "out.mp4", handle: path },
		});
		expect(invokeCommandMock).not.toHaveBeenCalled();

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
			position: 3,
		});
		// Not yet visible at final destination until close() commits.
		expect(committedFiles.has(path)).toBe(false);

		await writer.close();
		expect(destination.output.byteLength()).toBe(5);
		expect(committedFiles.get(path)).toEqual(new Uint8Array([9, 2, 3, 4, 5]));
	});

	test("abort discards uncommitted bytes without touching an existing target file", async () => {
		const path = "C:/tmp/existing.mp4";
		committedFiles.set(path, new Uint8Array([42]));
		const destination = await createStreamingExportDestination({
			format: "mp4",
			projectName: "p",
			saveTarget: { filename: "existing.mp4", handle: path },
		});
		const writer = destination.writable.getWriter();
		await writer.write({
			type: "write",
			data: new Uint8Array([1, 2]),
			position: 0,
		});
		await writer.abort();
		expect(committedFiles.get(path)).toEqual(new Uint8Array([42]));
		expect(activeSinks.size).toBe(0);
	});

	test("WebCodecs Worker and Native share identical staged/direct delivery without OPFS round-trip", async () => {
		// 1. Pre-picked saveTarget maps straight to native-path for both Native and WebCodecs.
		const directTarget = await prepareRendererExportTarget({
			jobId: "export-direct",
			projectId: "proj-1",
			outputKey: "export-direct.mp4",
			filename: "Direct.mp4",
			mimeType: "video/mp4",
			format: "mp4",
			saveTarget: { filename: "Direct.mp4", handle: "D:/Exports/Direct.mp4" },
		});
		expect(directTarget.destination).toEqual({
			mediaId: "export-direct",
			kind: "native-path",
			locator: "D:/Exports/Direct.mp4",
			mimeType: "video/mp4",
		});

		// Simulate WebCodecs Worker streaming into that exact destination via host-export-sink bridge.
		setWorkerNativeBinaryInvoke(async (pluginId, command, payload) => {
			expect(pluginId).toBe("host-export-sink");
			const envelope = JSON.parse(command) as {
				command: string;
				headers: Record<string, string>;
			};
			const written = await invokeCommandMock(envelope.command, payload, {
				headers: envelope.headers,
			});
			return new TextEncoder().encode(String(written));
		});
		const workerDest = await createExportJobDestination({
			jobId: "export-direct",
			destination: directTarget.destination,
			format: "mp4",
		});
		const directWriter = workerDest.writable.getWriter();
		await directWriter.write({
			type: "write",
			data: new Uint8Array([0x66, 0x74, 0x79, 0x70]),
			position: 0,
		});
		await directWriter.close();
		setWorkerNativeBinaryInvoke(null);

		expect(committedFiles.get("D:/Exports/Direct.mp4")).toEqual(
			new Uint8Array([0x66, 0x74, 0x79, 0x70]),
		);
		const committedDirect = await directTarget.commit({
			destination: directTarget.destination,
			mimeType: "video/mp4",
			byteLength: 4,
			providerId: "org.rimecut.web-codec",
		});
		expect(committedDirect.byteLength()).toBe(4);

		// 2. Unpicked saveTarget prepares one native stage path, delivers via Rust move without OPFS.
		const stagedTarget = await prepareRendererExportTarget({
			jobId: "export-staged",
			projectId: "proj-1",
			outputKey: "export-staged.mp4",
			filename: "My Project.mp4",
			mimeType: "video/mp4",
			format: "mp4",
			saveTarget: null,
		});
		expect(stagedTarget.destination).toEqual({
			mediaId: "export-staged",
			kind: "app-container-path",
			locator: "C:/AppData/pool/deliver/export-staged.mp4",
			mimeType: "video/mp4",
		});
		// Simulate Native encoder having written directly to the stage path.
		committedFiles.set(
			"C:/AppData/pool/deliver/export-staged.mp4",
			new Uint8Array([10, 20, 30, 40, 50]),
		);
		const committedStaged = await stagedTarget.commit({
			destination: stagedTarget.destination,
			mimeType: "video/mp4",
			byteLength: 5,
			providerId: "org.rimecut.native-windows",
		});
		await downloadStreamingExport(committedStaged);
		await committedStaged.close();
		expect(committedFiles.get("C:/Users/me/Downloads/My Project.mp4")).toEqual(
			new Uint8Array([10, 20, 30, 40, 50]),
		);
		expect(
			committedFiles.has("C:/AppData/pool/deliver/export-staged.mp4"),
		).toBe(false);
	});

	test("ContentUriChunkSink streams positioned chunks through Worker binary bridge too", async () => {
		const bridgedCalls: Array<{
			command: string;
			headers: Record<string, string>;
			bytes: Uint8Array;
		}> = [];
		setWorkerNativeBinaryInvoke(async (pluginId, command, payload) => {
			expect(pluginId).toBe("host-export-sink");
			const parsed = JSON.parse(command) as {
				command: string;
				headers: Record<string, string>;
			};
			bridgedCalls.push({
				command: parsed.command,
				headers: parsed.headers,
				bytes: new Uint8Array(payload),
			});
			return new TextEncoder().encode(String(payload.byteLength));
		});
		const uri = "content://media/external/video/media/99";
		const destination = await createExportJobDestination({
			jobId: "android-job",
			destination: {
				mediaId: "android-job",
				kind: "content-uri",
				locator: uri,
				mimeType: "video/mp4",
			},
			format: "mp4",
		});
		const writer = destination.writable.getWriter();
		await writer.write({
			type: "write",
			data: new Uint8Array([1, 2, 3, 4]),
			position: 0,
		});
		await writer.close();
		expect(destination.output.byteLength()).toBe(4);
		expect(bridgedCalls).toEqual([
			{
				command: "android_write_export_buffer",
				headers: {
					"x-output-uri": uri,
					"x-output-position": "0",
					"x-output-final": "0",
				},
				bytes: new Uint8Array([1, 2, 3, 4]),
			},
			{
				command: "android_write_export_buffer",
				headers: {
					"x-output-uri": uri,
					"x-output-final": "1",
				},
				bytes: new Uint8Array(0),
			},
		]);
	});
});
