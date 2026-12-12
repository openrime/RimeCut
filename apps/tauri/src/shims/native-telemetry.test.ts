import { afterEach, expect, spyOn, test } from "bun:test";
import * as commands from "../tauri/commands";
import {
	preparePathTelemetry,
	readPreparedTelemetry,
	extractPathTelemetry,
} from "./native-telemetry";

const encoder = new TextEncoder();
const restores: Array<() => void> = [];
afterEach(() => {
	for (const restore of restores.splice(0).reverse()) restore();
});

function transport(count = 2) {
	const metadata = encoder.encode(
		JSON.stringify({
			cameraBrand: "Rimelynx",
			gps: [],
			exposure: [],
			frameExposure: [],
		}),
	);
	const bytes = new Uint8Array(40 + metadata.length + count * 56);
	bytes.set(encoder.encode("RMT1"));
	const view = new DataView(bytes.buffer);
	view.setUint32(4, 1, true);
	view.setBigUint64(8, BigInt(bytes.length), true);
	view.setUint32(16, metadata.length, true);
	view.setUint32(20, count, true);
	bytes.set(metadata, 40);
	for (let i = 0; i < count; i++) {
		const at = 40 + metadata.length + i * 56;
		view.setBigInt64(at, BigInt(i * 1000 - 500), true);
		view.setFloat64(at + 8, i === count - 1 ? 3.25 : -1.5, true);
		view.setFloat64(at + 32, 9.80665, true);
	}
	return bytes;
}

function preparation(bytes: Uint8Array, count = 2) {
	return {
		telemetry: { imu: [], quaternions: [] },
		counts: {
			imu: count,
			quaternions: 0,
			stabilizationTargets: 0,
			currentOrientations: 0,
			magnetometer: 0,
			gps: 0,
			exposure: 0,
			frameExposure: 0,
		},
		byteLength: bytes.length,
		token: "test-token",
		sourceFingerprint: "file-identity",
		cacheHit: false,
		timings: { parseMs: 1, encodeMs: 1, totalMs: 2 },
	};
}

function serve(bytes: Uint8Array, onRead?: () => void) {
	const reads: Array<{ offset: number; length: number }> = [];
	const spy = spyOn(commands, "invokeCommand").mockImplementation(
		async <T>(_command: string, payload?: Record<string, unknown>) => {
			if (payload?.mode === "prepare")
				return encoder.encode(JSON.stringify(preparation(bytes))).buffer as T;
			const offset = Number(payload?.offset);
			const length = Number(payload?.length);
			reads.push({ offset, length });
			onRead?.();
			return bytes.slice(offset, offset + length).buffer as T;
		},
	);
	restores.push(() => spy.mockRestore());
	return reads;
}

test("native transport preserves signed time and exact IMU values", async () => {
	serve(transport());
	const result = await extractPathTelemetry("C:/fixture/native.rimv");
	expect(result.imu).toEqual([
		{ timestamp_us: -500, gyro: [-1.5, 0, 0], accel: [9.80665, 0, 0] },
		{ timestamp_us: 500, gyro: [3.25, 0, 0], accel: [9.80665, 0, 0] },
	]);
});

test("large transport is reassembled across bounded reads without corruption", async () => {
	const bytes = transport(80_000);
	const reads = serve(bytes);
	const prepared = await preparePathTelemetry("C:/fixture/large.rimv");
	const received = await readPreparedTelemetry(
		"C:/fixture/large.rimv",
		prepared,
	);
	expect(received).toEqual(bytes);
	expect(reads).toHaveLength(2);
	expect(reads.every((read) => read.length <= 4 * 1024 * 1024)).toBe(true);
});

test("rejects an extension ID instead of a four-byte container brand before IPC", async () => {
	const spy = spyOn(commands, "invokeCommand").mockImplementation(async () => {
		throw new Error("must not reach IPC");
	});
	restores.push(() => spy.mockRestore());
	await expect(
		preparePathTelemetry(
			"C:/fixture/brand.rimv",
			"com.rimecut.media-telemetry-rimv",
		),
	).rejects.toThrow("four printable ASCII bytes");
	expect(spy).not.toHaveBeenCalled();
});

test("cancelled import stops before requesting or storing another chunk", async () => {
	const controller = new AbortController();
	const bytes = transport(80_000);
	const reads = serve(bytes, () => controller.abort());
	const prepared = await preparePathTelemetry("C:/fixture/cancel.rimv");
	await expect(
		readPreparedTelemetry(
			"C:/fixture/cancel.rimv",
			prepared,
			controller.signal,
		),
	).rejects.toThrow();
	expect(reads).toHaveLength(1);
});

test("short block and invalid preparation reject rather than exposing partial telemetry", async () => {
	const bytes = transport();
	const spy = spyOn(commands, "invokeCommand").mockImplementation(
		async <T>(_command: string, payload?: Record<string, unknown>) =>
			(payload?.mode === "prepare"
				? encoder.encode(JSON.stringify(preparation(bytes))).buffer
				: bytes.slice(1).buffer) as T,
	);
	restores.push(() => spy.mockRestore());
	await expect(
		extractPathTelemetry("C:/fixture/truncated.rimv"),
	).rejects.toThrow("Truncated native telemetry block");
	spy.mockResolvedValue(
		encoder.encode(JSON.stringify({ ...preparation(bytes), byteLength: -1 }))
			.buffer,
	);
	await expect(preparePathTelemetry("C:/fixture/invalid.rimv")).rejects.toThrow(
		"Invalid native telemetry preparation",
	);
});
