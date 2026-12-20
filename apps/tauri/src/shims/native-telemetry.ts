import type { MediaSource } from "@rimecut/api";
import type { MediaTelemetry } from "@rimecut/media-telemetry";
import { decodeTelemetryTransport } from "@rimecut/media-telemetry";
import { invokeCommand } from "../tauri/commands";

export interface PreparedTelemetry {
	telemetry: MediaTelemetry;
	counts: Record<
		| "imu"
		| "quaternions"
		| "stabilizationTargets"
		| "currentOrientations"
		| "magnetometer"
		| "gps"
		| "exposure"
		| "frameExposure",
		number
	>;
	byteLength: number;
	token: string;
	cacheHit: boolean;
	sourceFingerprint: string;
	gpsBounds?: {
		minLat: number;
		maxLat: number;
		minLon: number;
		maxLon: number;
	};
	timings: { parseMs: number; encodeMs: number; totalMs: number };
}

export function telemetrySourcePath(source: MediaSource): string | undefined {
	if (source.kind === "native-path" || source.kind === "app-container-path")
		return source.path;
	if (source.kind === "content-uri") return source.uri;
	return undefined;
}

/** The host validates source identity on every prepare; only concurrent work is shared. */
const preparing = new Map<string, Promise<PreparedTelemetry>>();
const preparedBySource = new WeakMap<
	MediaSource,
	{ readonly path: string; readonly prepared: PreparedTelemetry }
>();

/**
 * Retain one host-validated preparation across `checkMediaAdmission` ->
 * `restoreMediaAssetBackgroundTasks` for the exact same `MediaSource` object.
 * Consumed at most once so subsequent admissions or restores always re-verify
 * the live file fingerprint on disk.
 */
export function stashPreparedSourceTelemetry(
	source: MediaSource,
	path: string,
	prepared: PreparedTelemetry,
): void {
	preparedBySource.set(source, { path, prepared });
}

export function takePreparedSourceTelemetry(
	source: MediaSource,
	path: string,
): PreparedTelemetry | undefined {
	const entry = preparedBySource.get(source);
	if (!entry) return undefined;
	preparedBySource.delete(source);
	return entry.path === path ? entry.prepared : undefined;
}
type TelemetryInvoke = <T>(
	command: string,
	payload?: Record<string, unknown>,
) => Promise<T>;

export function preparePathTelemetry(
	path: string,
	requiredBrand?: string,
	invoke: TelemetryInvoke = invokeCommand,
): Promise<PreparedTelemetry> {
	if (requiredBrand !== undefined && !/^[\x20-\x7e]{4}$/.test(requiredBrand)) {
		return Promise.reject(
			new Error("requiredBrand must contain four printable ASCII bytes"),
		);
	}
	const key = JSON.stringify([path, requiredBrand]);
	const pending = preparing.get(key);
	if (pending) return pending;
	const request = (async () => {
		const started = performance.now();
		const bytes = new Uint8Array(
			await invoke<ArrayBuffer>("media_extract_telemetry", {
				path,
				mode: "prepare",
				...(requiredBrand ? { requiredBrand } : {}),
			}),
		);
		const result = JSON.parse(
			new TextDecoder("utf-8", { fatal: true }).decode(bytes),
		) as PreparedTelemetry;
		if (
			!result ||
			typeof result.token !== "string" ||
			!result.token ||
			!Number.isSafeInteger(result.byteLength) ||
			result.byteLength < 40 ||
			typeof result.sourceFingerprint !== "string" ||
			!result.telemetry ||
			!result.counts ||
			[
				"imu",
				"quaternions",
				"stabilizationTargets",
				"currentOrientations",
				"magnetometer",
				"gps",
				"exposure",
				"frameExposure",
			].some(
				(key) =>
					!Number.isSafeInteger(
						result.counts[key as keyof PreparedTelemetry["counts"]],
					) || result.counts[key as keyof PreparedTelemetry["counts"]] < 0,
			)
		) {
			throw new Error("Invalid native telemetry preparation result");
		}
		for (const key of [
			"imu",
			"quaternions",
			"stabilizationTargets",
			"currentOrientations",
			"magnetometer",
			"gps",
			"exposure",
			"frameExposure",
		] as const) {
			for (const sample of result.telemetry[key] ?? []) {
				if (
					!Number.isSafeInteger(sample.timestamp_us) ||
					("frame_index" in sample && !Number.isSafeInteger(sample.frame_index))
				) {
					throw new Error(
						"Native telemetry endpoint exceeds safe integer precision",
					);
				}
			}
		}
		console.debug("[media-import] telemetry-prepare", {
			cacheHit: result.cacheHit,
			bytes: result.byteLength,
			...result.timings,
			roundTripMs: performance.now() - started,
		});
		return result;
	})();
	preparing.set(key, request);
	void request
		.finally(() => {
			if (preparing.get(key) === request) preparing.delete(key);
		})
		.catch(() => {});
	return request;
}

export async function readPreparedTelemetry(
	path: string,
	prepared: PreparedTelemetry,
	signal?: AbortSignal,
): Promise<Uint8Array> {
	signal?.throwIfAborted();
	const bytes = new Uint8Array(prepared.byteLength);
	const started = performance.now();
	for (let offset = 0; offset < bytes.length; ) {
		signal?.throwIfAborted();
		const length = Math.min(4 * 1024 * 1024, bytes.length - offset);
		const block = new Uint8Array(
			await invokeCommand<ArrayBuffer>("media_extract_telemetry", {
				path,
				mode: "read",
				token: prepared.token,
				offset,
				length,
			}),
		);
		signal?.throwIfAborted();
		if (block.byteLength !== length)
			throw new Error("Truncated native telemetry block");
		bytes.set(block, offset);
		offset += length;
	}
	console.debug("[media-import] telemetry-read", {
		bytes: bytes.length,
		durationMs: performance.now() - started,
	});
	return bytes;
}

export async function extractPathTelemetry(
	path: string,
	_source?: MediaSource,
	requiredBrand?: string,
): Promise<MediaTelemetry> {
	const prepared = await preparePathTelemetry(path, requiredBrand);
	return decodeTelemetryTransport(await readPreparedTelemetry(path, prepared));
}
