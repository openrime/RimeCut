import type { MediaTelemetry } from "./types";
import type { TelemetryWorkerResponse } from "./telemetry-worker-types";

type ParseTelemetry = (data: Uint8Array) => unknown;

interface TelemetryWasm {
	parseTelemetry: ParseTelemetry;
	parseTelemetryExtended?: ParseTelemetry;
	probeTelemetry: (header: Uint8Array) => boolean;
}

function isTelemetryWasm(value: unknown): value is TelemetryWasm {
	if (typeof value !== "object" || value === null) return false;
	const extended = Reflect.get(value, "parseTelemetryExtended");
	return (
		typeof Reflect.get(value, "parseTelemetry") === "function" &&
		typeof Reflect.get(value, "probeTelemetry") === "function" &&
		(extended === undefined || typeof extended === "function")
	);
}

function isUnsupportedFormat(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return (
		message === "UnsupportedFormat" || message.includes("UnsupportedFormat")
	);
}

// ---------------------------------------------------------------------------
// Worker lifecycle
// ---------------------------------------------------------------------------

interface PendingRequest {
	resolve: (value: MediaTelemetry | null) => void;
}

let worker: Worker | null = null;
let nextId = 0;
const pending = new Map<number, PendingRequest>();
function handleMessage(event: MessageEvent<TelemetryWorkerResponse>): void {
	const msg = event.data;
	const p = pending.get(msg.id);
	if (!p) return;
	pending.delete(msg.id);
	if (msg.type === "result") {
		p.resolve(msg.data ?? null);
	} else {
		if (!isUnsupportedFormat(msg.message)) {
			console.error("[media-telemetry] parseTelemetry error:", msg.message);
		}
		p.resolve(null);
	}
	// No pending requests → terminate the Worker to release its WASM
	// instance, thread, and heap. Next large-file import will spawn a fresh one.
	if (pending.size === 0) {
		terminateWorker();
	}
}

function handleError(event: ErrorEvent): void {
	console.error("[media-telemetry] Worker error:", event.message);
	for (const [, p] of pending) {
		p.resolve(null);
	}
	pending.clear();
	terminateWorker();
}

function terminateWorker(): void {
	if (worker) {
		worker.terminate();
		worker = null;
	}
}

function getWorker(): Worker {
	if (!worker) {
		worker = new Worker(new URL("./telemetry-worker.ts", import.meta.url), {
			type: "module",
		});
		worker.addEventListener("message", handleMessage);
		worker.addEventListener("error", handleError);
	}
	return worker;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Files above this threshold use a dedicated Worker with a block-cached
 * streaming reader (peak memory ≈ 37 MiB regardless of file size).
 *
 * Files at or below this threshold parse on the main thread, reusing the
 * already-loaded WASM instance — zero extra compilation, zero memory
 * pressure, and supports extension parsers (rime).
 */
const STREAMING_THRESHOLD = 256 * 1024 * 1024; // 256 MiB

/**
 * Extract telemetry from a video file.
 *
 * - ≤ 256 MiB: main-thread parse (shared WASM instance, no resource overhead).
 * - > 256 MiB: Worker with streaming reader (avoids multi-GB `arrayBuffer()`).
 *
 * Deduplicated per `File` identity: when multiple mediaDetectors
 * (any registered plugin, e.g. `plugin-map-view`, …) run back-to-back on the
 * same import, all callers share one parse. WeakMap-keyed so entries
 * disappear as soon as the caller's `File` reference is dropped — no
 * manual eviction, no cross-import leaks.
 */
const dumpedFiles = new Set<string>();
const inflight = new WeakMap<File, Promise<MediaTelemetry | null>>();

export function extractTelemetry(file: File): Promise<MediaTelemetry | null> {
	const cached = inflight.get(file);
	if (cached) return cached;
	const promise = runExtract(file);
	inflight.set(file, promise);
	return promise;
}

async function runExtract(file: File): Promise<MediaTelemetry | null> {
	let result: MediaTelemetry | null;
	if (file.size > STREAMING_THRESHOLD) {
		result = await extractInWorker(file);
	} else {
		result = await extractOnMainThread(file);
	}
	// Debug: set localStorage.RIMECUT_TELEMETRY_DUMP = "1" to download the
	// full parsed telemetry as a JSON file per import. Off by default —
	// the dump is multi-MB and floods the console on every clip.
	if (
		result &&
		typeof window !== "undefined" &&
		(() => {
			try {
				return window.localStorage?.getItem("RIMECUT_TELEMETRY_DUMP") === "1";
			} catch {
				return false;
			}
		})()
	) {
		dumpTelemetryToFile(result, file.name, file.size);
	}
	return result;
}

/** 全量 dump telemetry 到 JSON 文件（自动下载，同文件只 dump 一次） */
function dumpTelemetryToFile(
	t: MediaTelemetry,
	sourceName: string,
	fileSize: number,
): void {
	const key = `${sourceName}:${fileSize}`;
	if (dumpedFiles.has(key)) return;
	dumpedFiles.add(key);

	const imuCount = t.imu?.length ?? 0;
	const quatCount = t.quaternions?.length ?? 0;
	const gpsCount = t.gps?.length ?? 0;
	const exposureCount = t.exposure?.length ?? 0;
	console.log(
		`[telemetry-dump] ${sourceName}: camera=${t.cameraBrand}/${t.cameraModel}, imu=${imuCount} samples, quaternions=${quatCount} samples, gps=${gpsCount} points, exposure=${exposureCount} samples, dumping full data...`,
	);

	const dump = {
		_source: sourceName,
		_timestamp: new Date().toISOString(),
		_summary: {
			imu_samples: imuCount,
			quaternions: quatCount,
			gps_points: t.gps?.length ?? 0,
			exposure_samples: t.exposure?.length ?? 0,
		},
		camera_brand: t.cameraBrand,
		camera_model: t.cameraModel,
		imu_orientation: t.imuOrientation,
		frame_readout_time: t.frameReadoutTime,
		in_camera_stabilizer: t.inCameraStabilizer,
		lens: t.lens,
		dual_lens_calibration: t.dualLensCalibration,
		gps: t.gps,
		exposure: t.exposure,
		imu: t.imu,
		quaternions: t.quaternions,
		frameExposure: t.frameExposure,
	};

	const json = JSON.stringify(dump, null, 2);
	const blob = new Blob([json], { type: "application/json" });
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = `telemetry-${sourceName}.json`;
	document.body.appendChild(a);
	a.click();
	document.body.removeChild(a);
	URL.revokeObjectURL(url);
}

async function extractInWorker(file: File): Promise<MediaTelemetry | null> {
	try {
		const id = nextId++;
		const w = getWorker();
		return await new Promise<MediaTelemetry | null>((resolve) => {
			pending.set(id, { resolve });
			w.postMessage({ type: "parse", id, file });
		});
	} catch {
		// Worker unavailable — fall back to main-thread parse.
		// May OOM for multi-GB files, but at least attempts extraction.
		return extractOnMainThread(file);
	}
}

export async function probeTelemetry(header: Uint8Array): Promise<boolean> {
	const wasm = await getProbeWasm();
	return wasm.probeTelemetry(header);
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

// WASM binary requires async initialization — static import would eagerly
// pull the entire rimecut-wasm module for every consumer of this package
// (including those who only need storage/types).
let wasmReady: Promise<unknown> | null = null;
async function getProbeWasm(): Promise<TelemetryWasm> {
	wasmReady ??= import("rimecut-wasm");
	const wasm = await wasmReady;
	if (!isTelemetryWasm(wasm)) {
		throw new Error("rimecut-wasm does not expose the telemetry parser API");
	}
	return wasm;
}

async function extractOnMainThread(file: File): Promise<MediaTelemetry | null> {
	try {
		const wasm = await getProbeWasm();
		const buffer = await file.arrayBuffer();
		const parse = wasm.parseTelemetryExtended ?? wasm.parseTelemetry;
		const result = parse(new Uint8Array(buffer)) as MediaTelemetry;
		return result;
	} catch (err) {
		if (!isUnsupportedFormat(err)) {
			console.error("[media-telemetry] parseTelemetry error:", err);
		}
		return null;
	}
}
