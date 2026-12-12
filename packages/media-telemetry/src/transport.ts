import type {
	ImuSample,
	MagnetometerSample,
	MediaTelemetry,
	QuaternionSample,
} from "./types";

const HEADER_BYTES = 40;
export const binaryTrackNames = [
	"imu",
	"quaternions",
	"stabilizationTargets",
	"currentOrientations",
	"magnetometer",
] as const;
export type BinaryTrackName = (typeof binaryTrackNames)[number];
type Tracks = Required<Pick<MediaTelemetry, BinaryTrackName>>;
export const telemetryTrackStrides: Record<BinaryTrackName, number> = {
	imu: 56,
	quaternions: 40,
	stabilizationTargets: 40,
	currentOrientations: 40,
	magnetometer: 32,
};

/** IndexedDB record; sample objects are reconstructed only at the consumer API. */
export interface CompactTelemetryTrack {
	version: 1;
	count: number;
	bytes: ArrayBuffer;
}

function safeInteger(value: unknown, field: string): asserts value is number {
	if (typeof value !== "number" || !Number.isSafeInteger(value)) {
		throw new Error(`Telemetry ${field} must be a safe integer`);
	}
}

function timestamp(view: DataView, offset: number): number {
	const value = Number(view.getBigInt64(offset, true));
	if (!Number.isSafeInteger(value)) {
		throw new Error("Telemetry timestamp_us exceeds the safe integer range");
	}
	return value;
}

function validateMetadata(value: unknown): asserts value is MediaTelemetry {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("Telemetry metadata must be an object");
	}
	const metadata = value as Record<string, unknown>;
	for (const name of binaryTrackNames) {
		if (
			metadata[name] !== undefined &&
			(!Array.isArray(metadata[name]) || metadata[name].length !== 0)
		) {
			throw new Error("Telemetry metadata contains duplicate binary tracks");
		}
	}
	for (const name of ["gps", "exposure", "frameExposure"] as const) {
		const rows = metadata[name];
		if (rows === undefined) continue;
		if (!Array.isArray(rows))
			throw new Error(`Telemetry ${name} must be an array`);
		for (const row of rows) {
			if (row === null || typeof row !== "object" || Array.isArray(row)) {
				throw new Error(`Invalid telemetry ${name} sample`);
			}
			safeInteger(row.timestamp_us, `${name}.timestamp_us`);
			if (name === "frameExposure") {
				safeInteger(row.frame_index, "frameExposure.frame_index");
				if (row.frame_index < 0)
					throw new Error("Telemetry frame_index must be nonnegative");
			}
		}
	}
}

/** Validate the envelope without creating high-rate sample objects. Views borrow bytes. */
export function parseTelemetryTransport(bytes: Uint8Array): {
	metadata: MediaTelemetry;
	tracks: Record<BinaryTrackName, Uint8Array>;
} {
	if (
		bytes.byteLength < HEADER_BYTES ||
		bytes[0] !== 82 ||
		bytes[1] !== 77 ||
		bytes[2] !== 84 ||
		bytes[3] !== 49
	) {
		throw new Error("Invalid telemetry transport header");
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (view.getUint32(4, true) !== 1)
		throw new Error("Unsupported telemetry transport version");
	if (view.getBigUint64(8, true) !== BigInt(bytes.byteLength)) {
		throw new Error("Telemetry transport total length mismatch");
	}
	const metadataLength = view.getUint32(16, true);
	const counts = binaryTrackNames.map((_, index) =>
		view.getUint32(20 + index * 4, true),
	);
	const expected = counts.reduce(
		(total, count, index) =>
			total + count * telemetryTrackStrides[binaryTrackNames[index]],
		HEADER_BYTES + metadataLength,
	);
	if (expected !== bytes.byteLength)
		throw new Error("Telemetry transport track length mismatch");
	let cursor = HEADER_BYTES + metadataLength;
	const metadata: unknown = JSON.parse(
		new TextDecoder("utf-8", { fatal: true }).decode(
			bytes.subarray(HEADER_BYTES, cursor),
		),
	);
	validateMetadata(metadata);
	const tracks = {} as Record<BinaryTrackName, Uint8Array>;
	for (let index = 0; index < binaryTrackNames.length; index++) {
		const name = binaryTrackNames[index];
		const end = cursor + counts[index] * telemetryTrackStrides[name];
		tracks[name] = bytes.subarray(cursor, end);
		cursor = end;
	}
	return { metadata, tracks };
}

/** Copy a validated transport track into an independently owned IndexedDB record. */
export function compactTelemetryTrack(
	name: BinaryTrackName,
	bytes: Uint8Array,
): CompactTelemetryTrack {
	const stride = telemetryTrackStrides[name];
	if (bytes.byteLength % stride !== 0)
		throw new Error("Invalid telemetry track length");
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	for (let offset = 0; offset < bytes.byteLength; offset += stride)
		timestamp(view, offset);
	return {
		version: 1,
		count: bytes.byteLength / stride,
		bytes: bytes.slice().buffer,
	};
}

export function encodeTelemetryTrack<N extends BinaryTrackName>(
	name: N,
	samples: Tracks[N],
): CompactTelemetryTrack {
	if (samples.length > 0xffffffff)
		throw new Error("Telemetry track exceeds u32 sample count");
	const bytes = new ArrayBuffer(samples.length * telemetryTrackStrides[name]);
	const view = new DataView(bytes);
	for (let index = 0; index < samples.length; index++) {
		const sample = samples[index];
		const offset = index * telemetryTrackStrides[name];
		safeInteger(sample.timestamp_us, "timestamp_us");
		view.setBigInt64(offset, BigInt(sample.timestamp_us), true);
		if (name === "imu") {
			const imu = sample as ImuSample;
			for (let axis = 0; axis < 3; axis++) {
				view.setFloat64(offset + 8 + axis * 8, imu.gyro[axis], true);
				view.setFloat64(offset + 32 + axis * 8, imu.accel[axis], true);
			}
		} else if (name === "magnetometer") {
			const mag = sample as MagnetometerSample;
			for (let axis = 0; axis < 3; axis++)
				view.setFloat64(offset + 8 + axis * 8, mag.mag[axis], true);
		} else {
			const quat = sample as QuaternionSample;
			view.setFloat64(offset + 8, quat.w, true);
			view.setFloat64(offset + 16, quat.x, true);
			view.setFloat64(offset + 24, quat.y, true);
			view.setFloat64(offset + 32, quat.z, true);
		}
	}
	return { version: 1, count: samples.length, bytes };
}

function decodeTrackBytes<N extends BinaryTrackName>(
	name: N,
	bytes: Uint8Array,
): Tracks[N] {
	const stride = telemetryTrackStrides[name];
	if (bytes.byteLength % stride !== 0)
		throw new Error("Invalid telemetry track length");
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const samples = new Array(bytes.byteLength / stride);
	for (let index = 0; index < samples.length; index++) {
		const offset = index * stride;
		const timestamp_us = timestamp(view, offset);
		if (name === "imu") {
			samples[index] = {
				timestamp_us,
				gyro: [
					view.getFloat64(offset + 8, true),
					view.getFloat64(offset + 16, true),
					view.getFloat64(offset + 24, true),
				],
				accel: [
					view.getFloat64(offset + 32, true),
					view.getFloat64(offset + 40, true),
					view.getFloat64(offset + 48, true),
				],
			};
		} else if (name === "magnetometer") {
			samples[index] = {
				timestamp_us,
				mag: [
					view.getFloat64(offset + 8, true),
					view.getFloat64(offset + 16, true),
					view.getFloat64(offset + 24, true),
				],
			};
		} else {
			samples[index] = {
				timestamp_us,
				w: view.getFloat64(offset + 8, true),
				x: view.getFloat64(offset + 16, true),
				y: view.getFloat64(offset + 24, true),
				z: view.getFloat64(offset + 32, true),
			};
		}
	}
	return samples as Tracks[N];
}

export function decodeTelemetryTrack<N extends BinaryTrackName>(
	name: N,
	track: CompactTelemetryTrack,
): Tracks[N] {
	if (
		track.version !== 1 ||
		!Number.isSafeInteger(track.count) ||
		track.count < 0 ||
		track.count > 0xffffffff ||
		!(track.bytes instanceof ArrayBuffer) ||
		track.bytes.byteLength !== track.count * telemetryTrackStrides[name]
	) {
		throw new Error("Invalid compact telemetry track");
	}
	return decodeTrackBytes(name, new Uint8Array(track.bytes));
}

/** Decode the Rust transport while preserving all metadata and exact f64 samples. */
export function decodeTelemetryTransport(bytes: Uint8Array): MediaTelemetry {
	const { metadata, tracks } = parseTelemetryTransport(bytes);
	return {
		...metadata,
		imu: decodeTrackBytes("imu", tracks.imu),
		quaternions: decodeTrackBytes("quaternions", tracks.quaternions),
		stabilizationTargets: decodeTrackBytes(
			"stabilizationTargets",
			tracks.stabilizationTargets,
		),
		currentOrientations: decodeTrackBytes(
			"currentOrientations",
			tracks.currentOrientations,
		),
		magnetometer: decodeTrackBytes("magnetometer", tracks.magnetometer),
	};
}
