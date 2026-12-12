/// <reference lib="webworker" />
// --- Telemetry extraction Worker ---
//
// Runs all telemetry parsing off the main thread. Two modes:
//
// • Small files (≤ 256 MiB): `FileReaderSync` reads the full buffer, then
//   `parseTelemetry(&[u8])` runs in WASM — supports extension parsers
//   (rime) and is identical to the old main-thread path.
//
// • Large files (> 256 MiB): `parseTelemetryStreaming(readAt, size)` uses a
//   block-cached `Read + Seek` inside WASM. The JS callback reads 1 MiB
//   slices via `FileReaderSync.readAsArrayBuffer(file.slice(…))`. A typical
//   3 GB DJI .osv parse touches ~30 MB (moov atom + metadata tracks) instead
//   of buffering the entire file.

import type { MediaTelemetry } from "./types";
import type {
	TelemetryWorkerRequest,
	TelemetryWorkerResponse,
} from "./telemetry-worker-types";

type ParseTelemetry = (data: Uint8Array) => unknown;
type ParseTelemetryStreaming = (
	readAt: (offset: number, length: number) => Uint8Array,
	fileSize: number,
) => unknown;

interface TelemetryWasm {
	parseTelemetry: ParseTelemetry;
	parseTelemetryStreaming: ParseTelemetryStreaming;
	parseTelemetryExtended?: ParseTelemetry;
	parseTelemetryExtendedStreaming?: ParseTelemetryStreaming;
}

function isTelemetryWasm(value: unknown): value is TelemetryWasm {
	if (typeof value !== "object" || value === null) return false;
	const extended = Reflect.get(value, "parseTelemetryExtended");
	const extendedStreaming = Reflect.get(
		value,
		"parseTelemetryExtendedStreaming",
	);
	return (
		typeof Reflect.get(value, "parseTelemetry") === "function" &&
		typeof Reflect.get(value, "parseTelemetryStreaming") === "function" &&
		(extended === undefined || typeof extended === "function") &&
		(extendedStreaming === undefined || typeof extendedStreaming === "function")
	);
}

/** Files above this threshold use the streaming reader. */
const STREAMING_THRESHOLD = 256 * 1024 * 1024; // 256 MiB

// WASM binary requires async initialization — static import cannot work
// because webpack resolves the .wasm URL at runtime, and eager loading
// would pull the full rimecut-wasm module before the first parse request.
let wasmReady: Promise<unknown> | null = null;
async function getWasm(): Promise<TelemetryWasm> {
	wasmReady ??= import("rimecut-wasm");
	const wasm = await wasmReady;
	if (!isTelemetryWasm(wasm)) {
		throw new Error("rimecut-wasm does not expose the telemetry parser API");
	}
	return wasm;
}

self.onmessage = async (event: MessageEvent<TelemetryWorkerRequest>) => {
	const { type, id, file } = event.data;
	if (type !== "parse") return;

	try {
		const wasm = await getWasm();
		let result: MediaTelemetry;

		if (file.size > STREAMING_THRESHOLD) {
			// Streaming: WASM drives Read+Seek via JS callback. Only the bytes
			// the parser seeks to are ever read — typically 10–50 MiB for any
			// file size.
			const readerSync = new FileReaderSync();
			const readAt = (offset: number, length: number): Uint8Array => {
				const blob = file.slice(offset, offset + length);
				return new Uint8Array(readerSync.readAsArrayBuffer(blob));
			};
			const parseStreaming =
				wasm.parseTelemetryExtendedStreaming ?? wasm.parseTelemetryStreaming;
			result = parseStreaming(readAt, file.size) as MediaTelemetry;
		} else {
			// Small file: full buffer — identical to the old path, supports
			// extension parsers (rime).
			const readerSync = new FileReaderSync();
			const buffer = readerSync.readAsArrayBuffer(file);
			const parse = wasm.parseTelemetryExtended ?? wasm.parseTelemetry;
			result = parse(new Uint8Array(buffer)) as MediaTelemetry;
		}

		const response: TelemetryWorkerResponse = {
			type: "result",
			id,
			data: result,
		};
		self.postMessage(response);
	} catch (err) {
		const response: TelemetryWorkerResponse = {
			type: "error",
			id,
			message: err instanceof Error ? err.message : String(err),
		};
		self.postMessage(response);
	}
};
