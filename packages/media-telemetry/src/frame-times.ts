import type { DualLensCalibration, ExposureSample } from "./types";

/** Portable source-video PTS in microseconds. The Public Rust time crate owns the codec. */
export interface EncodedVideoFrameTimes {
	encoding: "delta-varint-us-v1" | "f64-le-us-v1";
	count: number;
	data: string;
}

export type VideoFrameTimes = readonly number[] | EncodedVideoFrameTimes;

interface FrameTimesWasm {
	encodeVideoFrameTimesJson(times: Float64Array): string;
	decodeVideoFrameTimes(
		encoding: string,
		count: number,
		data: string,
	): Float64Array;
	copyVideoFrameTimes(times: Float64Array): Float64Array;
	matchFrameExposureCenters(
		pts: Float64Array,
		exposureTimes: Float64Array,
		shutterUs: Float64Array,
	): Float64Array | undefined;
}

let bindings: FrameTimesWasm | undefined;
let initialization: Promise<void> | undefined;

/** Await once at the asynchronous host boundary. Rejected initialization is cached too. */
export function initializeVideoFrameTimes(): Promise<void> {
	initialization ??= import("rimecut-wasm").then((wasm) => {
		if (
			typeof wasm.encodeVideoFrameTimesJson !== "function" ||
			typeof wasm.decodeVideoFrameTimes !== "function" ||
			typeof wasm.copyVideoFrameTimes !== "function"
		) {
			throw new Error("rimecut-wasm does not expose the frame timing API");
		}
		bindings = wasm;
	});
	return initialization;
}

function requireBindings(): FrameTimesWasm {
	if (!bindings) {
		throw new Error(
			"[media-telemetry] frame timing is not initialized; await initializeVideoFrameTimes() at the host boundary",
		);
	}
	return bindings;
}

export function encodeVideoFrameTimes(
	times: readonly number[],
): EncodedVideoFrameTimes {
	return JSON.parse(
		requireBindings().encodeVideoFrameTimesJson(Float64Array.from(times)),
	) as EncodedVideoFrameTimes;
}

export function decodeVideoFrameTimes(times: VideoFrameTimes): Float64Array {
	const wasm = requireBindings();
	if (Array.isArray(times))
		return wasm.copyVideoFrameTimes(Float64Array.from(times));
	const encoded = times as EncodedVideoFrameTimes;
	if (
		typeof encoded.data !== "string" ||
		typeof encoded.encoding !== "string" ||
		typeof encoded.count !== "number"
	) {
		throw new Error("Invalid video frame timing header");
	}
	return wasm.decodeVideoFrameTimes(
		encoded.encoding,
		encoded.count,
		encoded.data,
	);
}
export function hasInsvExposureClock(
	gyro: { dualLensCalibration?: DualLensCalibration } | undefined | null,
): boolean {
	return gyro?.dualLensCalibration?.insvOmniV6?.length === 2;
}

export interface FrameExposureTiming {
	readonly pts: Float64Array;
	readonly centers: Float64Array;
}

export async function resolveFrameExposureTiming(
	gyro: {
		dualLensCalibration?: DualLensCalibration;
		videoFrameTimesUs?: VideoFrameTimes;
	},
	exposure: readonly ExposureSample[] | undefined,
): Promise<FrameExposureTiming | undefined> {
	if (
		!hasInsvExposureClock(gyro) ||
		!gyro.videoFrameTimesUs ||
		!exposure?.length
	)
		return undefined;
	await initializeVideoFrameTimes();
	const pts = decodeVideoFrameTimes(gyro.videoFrameTimesUs);
	const centers = requireBindings().matchFrameExposureCenters(
		pts,
		Float64Array.from(exposure, (sample) => sample.timestamp_us),
		Float64Array.from(exposure, (sample) => (sample.shutterSpeed ?? 0) * 1e6),
	);
	return centers?.length ? { pts, centers } : undefined;
}

/** Apply the verified frame clock to an exact PTS or to a continuous pose query. */
export function frameExposureCenterUs(
	timing: FrameExposureTiming,
	pts: number,
): number {
	let low = 0;
	let high = timing.pts.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (timing.pts[mid] < pts) low = mid + 1;
		else high = mid;
	}
	const last = timing.pts.length - 1;
	if (low === 0) return pts + (timing.centers[0] - timing.pts[0]);
	if (low > last) return pts + (timing.centers[last] - timing.pts[last]);
	const t =
		(pts - timing.pts[low - 1]) / (timing.pts[low] - timing.pts[low - 1]);
	return (
		timing.centers[low - 1] +
		t * (timing.centers[low] - timing.centers[low - 1])
	);
}
