import type { MediaSourceDescriptor } from "@rimecut/api/headless";
import { OPFSAdapter } from "@/services/storage/opfs-adapter";
import type { TauriInvoke } from "./tauri-engine";

/**
 * Bridge a finished native `pool` export from the app-owned staging root into
 * the browser OPFS directory the public pipeline reads.
 *
 * Rust owns encoding and the terminal state; this transport step is the only
 * writer of the committed pool bytes. The staged file is streamed in bounded
 * ranges straight into an OPFS writable, so a multi-gigabyte export never
 * accumulates in JS memory. Success is reported to the consumer only after the
 * stream is closed and the readback length matches, so a failed commit must
 * fail the job instead of leaving a "succeeded" export whose file is missing.
 */

/** `media_read_range` caps one IPC response; chunks stay at or below this. */
const MEDIA_RANGE_CHUNK_BYTES = 16 * 1024 * 1024;

export interface ExportStageDescriptor {
	readonly jobId: string;
	readonly path: string;
	readonly byteLength: number;
	readonly directory: string;
	readonly key: string;
}

/** Minimal structural view of a `FileSystemWritableFileStream`. */
export interface PoolCommitWritable {
	write(data: Uint8Array<ArrayBuffer>): Promise<void>;
	close(): Promise<void>;
	abort(reason?: unknown): Promise<void>;
}

/** Minimal structural view of `OPFSAdapter`, injectable for tests. */
export interface PoolCommitAdapter {
	get(key: string): Promise<{ size: number } | null>;
	createWritable(key: string): Promise<PoolCommitWritable>;
	remove(key: string): Promise<void>;
}

export interface CommitStagedPoolOutputInput {
	readonly invoke: TauriInvoke;
	readonly jobId: string;
	readonly destination: MediaSourceDescriptor;
	/** Pool mime type; OPFS derives the file type from the key, kept for the
	 * canonical result metadata the relay already carries. */
	readonly mimeType: string;
	/** Test seam; production uses `OPFSAdapter`. */
	readonly openAdapter?: (directory: string) => PoolCommitAdapter;
	/** Test seam for multi-chunk streaming; production uses the IPC cap. */
	readonly chunkBytes?: number;
}

/**
 * Failure shape the relay's `normalizeExportError` already understands. A
 * plain object (not `Error`) keeps `code` and `detail` intact.
 */
export interface PoolCommitFailure {
	code: "export-failed";
	message: string;
	detail: Record<string, unknown>;
}

const POOL_COMMIT_ERROR_CODE = "export-failed" as const;

/** One failure shape for every abort path: the relay normalizes it unchanged. */
function poolCommitFailure(
	message: string,
	detail: Record<string, unknown>,
): PoolCommitFailure {
	return { code: POOL_COMMIT_ERROR_CODE, message, detail };
}

function splitPoolLocator(locator: string): { directory: string; key: string } {
	const separator = locator.lastIndexOf("/");
	if (separator < 1 || separator === locator.length - 1) {
		throw poolCommitFailure("pool export locator must be directory/key", {
			locator,
		});
	}
	return {
		directory: locator.slice(0, separator),
		key: locator.slice(separator + 1),
	};
}

async function releaseStage(invoke: TauriInvoke, jobId: string): Promise<void> {
	try {
		await invoke<void>("headless_export_stage_release", { jobId });
	} catch {
		// Cleanup is best effort: the committed pool file is what the consumer
		// reads, and the stage is removed on the next job/session boundary.
	}
}

export async function commitStagedPoolOutput(
	input: CommitStagedPoolOutputInput,
): Promise<void> {
	const { invoke, jobId, destination } = input;
	if (destination.kind !== "pool") {
		throw poolCommitFailure(
			"only a pool destination has staged native output",
			{
				jobId,
				destinationKind: destination.kind,
			},
		);
	}
	const { directory, key } = splitPoolLocator(destination.locator);
	let adapter: PoolCommitAdapter | null = null;
	let writable: PoolCommitWritable | null = null;
	let streamClosed = false;
	try {
		const stage = await invoke<ExportStageDescriptor>("headless_export_stage", {
			jobId,
		});
		if (stage.directory !== directory || stage.key !== key) {
			throw poolCommitFailure(
				"staged output does not match the requested pool key",
				{
					jobId,
					stageDirectory: stage.directory,
					stageKey: stage.key,
					directory,
					key,
				},
			);
		}
		if (!Number.isSafeInteger(stage.byteLength) || stage.byteLength <= 0) {
			throw poolCommitFailure(
				"staged output length is not a positive byte count",
				{
					jobId,
					stageByteLength: stage.byteLength,
				},
			);
		}
		const stagedSize = await invoke<number>("media_source_size", {
			path: stage.path,
		});
		if (stagedSize !== stage.byteLength) {
			throw poolCommitFailure(
				"staged output length changed before the pool commit",
				{
					jobId,
					stagedSize,
					stageByteLength: stage.byteLength,
				},
			);
		}

		const poolAdapter = (
			input.openAdapter ?? ((name) => new OPFSAdapter(name))
		)(directory);
		adapter = poolAdapter;
		writable = await poolAdapter.createWritable(key);
		const chunkLimit =
			input.chunkBytes !== undefined && input.chunkBytes > 0
				? Math.min(input.chunkBytes, MEDIA_RANGE_CHUNK_BYTES)
				: MEDIA_RANGE_CHUNK_BYTES;
		let offset = 0;
		while (offset < stage.byteLength) {
			const end = Math.min(offset + chunkLimit, stage.byteLength);
			const buffer = await invoke<ArrayBuffer>("media_read_range", {
				path: stage.path,
				start: offset,
				end,
			});
			const bytes = new Uint8Array(buffer);
			if (bytes.byteLength !== end - offset) {
				throw poolCommitFailure(
					"staged export bytes ended before the reported length",
					{
						path: stage.path,
						offset,
						expected: end - offset,
						received: bytes.byteLength,
					},
				);
			}
			// Flush each bounded range immediately: no whole-file retention.
			await writable.write(bytes);
			offset = end;
		}
		await writable.close();
		streamClosed = true;
		const readback = await poolAdapter.get(key).catch(() => null);
		if (!readback || readback.size !== stage.byteLength) {
			// A pool file with the wrong length is not usable output; remove it
			// so a later read cannot mistake it for a committed export.
			await poolAdapter.remove(key).catch(() => undefined);
			throw poolCommitFailure(
				"pool output could not be read back after commit",
				{
					jobId,
					key,
					byteLength: readback?.size ?? null,
					stageByteLength: stage.byteLength,
				},
			);
		}
		await releaseStage(invoke, jobId);
	} catch (error) {
		if (adapter && !streamClosed) {
			if (writable) await writable.abort(error).catch(() => undefined);
			// A failed open/stream must not leave an empty or truncated pool
			// entry behind.
			await adapter.remove(key).catch(() => undefined);
		}
		await releaseStage(invoke, jobId);
		if (isPoolCommitFailure(error)) throw error;
		throw poolCommitFailure(
			error instanceof Error ? error.message : String(error),
			{ jobId, locator: destination.locator },
		);
	}
}

function isPoolCommitFailure(error: unknown): error is PoolCommitFailure {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		error.code === POOL_COMMIT_ERROR_CODE
	);
}
