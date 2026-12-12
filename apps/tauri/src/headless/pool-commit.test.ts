import { expect, test } from "bun:test";
import type { MediaSourceDescriptor } from "@rimecut/api/headless";
import { commitStagedPoolOutput } from "./pool-commit";
import type { PoolCommitAdapter, PoolCommitWritable } from "./pool-commit";
import type { TauriInvoke } from "./tauri-engine";

const LOCATOR = "prj-1/export-42.mp4";

function poolDestination(): MediaSourceDescriptor {
	return {
		mediaId: "export-42",
		kind: "pool",
		locator: LOCATOR,
		mimeType: "video/mp4",
	};
}

function createHarness(options?: {
	bytes?: Uint8Array;
	stageByteLength?: number;
	stagedSize?: number;
	readbackSize?: number;
	failRelease?: boolean;
	failReadAt?: number;
}) {
	const bytes = options?.bytes ?? new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
	const calls: string[] = [];
	const files = new Map<string, { bytes: Uint8Array }>();
	const released: string[] = [];
	const writeCalls: number[] = [];
	const aborted: string[] = [];
	let reads = 0;
	const invoke = (async <T>(
		cmd: string,
		args?: Record<string, unknown>,
	): Promise<T> => {
		calls.push(cmd);
		if (cmd === "headless_export_stage") {
			return {
				jobId: "export-42",
				path: `C:\\data\\pool\\${LOCATOR}`,
				byteLength: options?.stageByteLength ?? bytes.byteLength,
				directory: "prj-1",
				key: "export-42.mp4",
			} as unknown as T;
		}
		if (cmd === "media_source_size")
			return (options?.stagedSize ??
				options?.stageByteLength ??
				bytes.byteLength) as unknown as T;
		if (cmd === "media_read_range") {
			reads += 1;
			const start = typeof args?.start === "number" ? args.start : 0;
			const end = typeof args?.end === "number" ? args.end : bytes.byteLength;
			if (options?.failReadAt === reads) {
				// Short read: the transport must not commit a truncated file.
				return bytes.slice(start, Math.max(start, end - 1))
					.buffer as unknown as T;
			}
			return bytes.slice(start, end).buffer as unknown as T;
		}
		if (cmd === "headless_export_stage_release") {
			if (options?.failRelease) throw new Error("release exploded");
			released.push("export-42");
			return undefined as unknown as T;
		}
		throw new Error(`unexpected command ${cmd}`);
	}) as TauriInvoke;
	const adapter: PoolCommitAdapter = {
		async get(key) {
			const file = files.get(key);
			return file
				? { size: options?.readbackSize ?? file.bytes.byteLength }
				: null;
		},
		async createWritable(key) {
			files.set(key, { bytes: new Uint8Array(0) });
			const writable: PoolCommitWritable = {
				async write(chunk) {
					const existing = files.get(key);
					if (!existing) throw new Error("writable is not open");
					const next = new Uint8Array(
						existing.bytes.byteLength + chunk.byteLength,
					);
					next.set(existing.bytes);
					next.set(chunk, existing.bytes.byteLength);
					files.set(key, { bytes: next });
					writeCalls.push(chunk.byteLength);
				},
				async close() {},
				async abort() {
					files.delete(key);
					aborted.push(key);
				},
			};
			return writable;
		},
		async remove(key) {
			files.delete(key);
		},
	};
	return { invoke, adapter, files, released, calls, writeCalls, aborted };
}

test("streams bounded chunks into the pool key and releases the stage", async () => {
	const harness = createHarness();
	await commitStagedPoolOutput({
		invoke: harness.invoke,
		jobId: "export-42",
		destination: poolDestination(),
		mimeType: "video/mp4",
		openAdapter: () => harness.adapter,
		chunkBytes: 4,
	});
	const committed = harness.files.get("export-42.mp4");
	expect(committed).toBeDefined();
	expect([...(committed?.bytes ?? [])]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
	// Two bounded writes prove the file is flushed as it is read, not buffered
	// into one Blob before the OPFS write starts.
	expect(harness.writeCalls).toEqual([4, 4]);
	expect(harness.released).toEqual(["export-42"]);
	expect(
		harness.calls.filter((call) => call === "media_read_range"),
	).toHaveLength(2);
});

test("a readback with the wrong length fails the job and removes the pool file", async () => {
	const harness = createHarness({ readbackSize: 3 });
	await expect(
		commitStagedPoolOutput({
			invoke: harness.invoke,
			jobId: "export-42",
			destination: poolDestination(),
			mimeType: "video/mp4",
			openAdapter: () => harness.adapter,
		}),
	).rejects.toMatchObject({ code: "export-failed" });
	expect(harness.files.size).toBe(0);
	expect(harness.released).toEqual(["export-42"]);
});

test("a staged file whose length disagrees with the reported bytes never reaches OPFS", async () => {
	const harness = createHarness({ stageByteLength: 32, stagedSize: 64 });
	await expect(
		commitStagedPoolOutput({
			invoke: harness.invoke,
			jobId: "export-42",
			destination: poolDestination(),
			mimeType: "video/mp4",
			openAdapter: () => harness.adapter,
		}),
	).rejects.toMatchObject({ code: "export-failed" });
	expect(harness.files.size).toBe(0);
	expect(harness.released).toEqual(["export-42"]);
});

test("a short staged read aborts the stream and leaves no partial pool file", async () => {
	const harness = createHarness({
		stageByteLength: 8,
		failReadAt: 2,
	});
	await expect(
		commitStagedPoolOutput({
			invoke: harness.invoke,
			jobId: "export-42",
			destination: poolDestination(),
			mimeType: "video/mp4",
			openAdapter: () => harness.adapter,
			chunkBytes: 4,
		}),
	).rejects.toMatchObject({ code: "export-failed" });
	expect(harness.aborted).toEqual(["export-42.mp4"]);
	expect(harness.files.size).toBe(0);
	expect(harness.released).toEqual(["export-42"]);
});

test("a non-pool destination is rejected instead of inventing a pool key", async () => {
	const harness = createHarness();
	await expect(
		commitStagedPoolOutput({
			invoke: harness.invoke,
			jobId: "export-42",
			destination: {
				mediaId: "export-42",
				kind: "native-path",
				locator: "C:\\out.mp4",
			},
			mimeType: "video/mp4",
			openAdapter: () => harness.adapter,
		}),
	).rejects.toMatchObject({ code: "export-failed" });
	expect(harness.files.size).toBe(0);
});

test("a locator that drops the key is rejected before any bridge work", async () => {
	const harness = createHarness();
	await expect(
		commitStagedPoolOutput({
			invoke: harness.invoke,
			jobId: "export-42",
			destination: {
				mediaId: "export-42",
				kind: "pool",
				locator: "prj-1/",
			},
			mimeType: "video/mp4",
			openAdapter: () => harness.adapter,
		}),
	).rejects.toMatchObject({ code: "export-failed" });
	expect(harness.files.size).toBe(0);
});

test("release failure after a verified streamed commit does not fail the export", async () => {
	const harness = createHarness({ failRelease: true });
	await commitStagedPoolOutput({
		invoke: harness.invoke,
		jobId: "export-42",
		destination: poolDestination(),
		mimeType: "video/mp4",
		openAdapter: () => harness.adapter,
	});
	expect(harness.files.size).toBe(1);
	expect(harness.aborted).toEqual([]);
});
