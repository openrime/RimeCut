import { describe, expect, it } from "bun:test";
import fixture from "../../../../rust/crates/media-telemetry-types/tests/fixtures/transport-v1.json";
import {
	compactTelemetryTrack,
	decodeTelemetryTrack,
	decodeTelemetryTransport,
	encodeTelemetryTrack,
} from "../transport";

function fixtureBytes(): Uint8Array {
	return Uint8Array.from(fixture.hex.match(/../g)!, (byte) =>
		Number.parseInt(byte, 16),
	);
}

function metadataEnvelope(json: string): Uint8Array {
	const metadata = new TextEncoder().encode(json);
	const bytes = new Uint8Array(40 + metadata.byteLength);
	const view = new DataView(bytes.buffer);
	bytes.set([82, 77, 84, 49]);
	view.setUint32(4, 1, true);
	view.setBigUint64(8, BigInt(bytes.byteLength), true);
	view.setUint32(16, metadata.byteLength, true);
	bytes.set(metadata, 40);
	return bytes;
}

describe("telemetry transport v1", () => {
	it("matches the shared Rust fixture, including all metadata and exact f64 values", () => {
		const decoded = decodeTelemetryTransport(fixtureBytes());
		expect(decoded).toEqual(fixture.expected);
		expect(Object.is(decoded.imu?.[0].gyro[1], -0)).toBe(true);
		expect(decoded.imu?.[0].gyro[2]).toBe(Number.MIN_VALUE);
		expect(decoded.imu?.[0].accel[0]).toBe(1.2345678901234567);
		expect(decoded.imu?.[0].timestamp_us).toBe(Number.MIN_SAFE_INTEGER);
		expect(decoded.quaternions?.[0].timestamp_us).toBe(Number.MAX_SAFE_INTEGER);
	});

	it("honors Uint8Array offsets and empty tracks", () => {
		const bytes = fixtureBytes();
		const padded = new Uint8Array(bytes.byteLength + 15);
		padded.set(bytes, 7);
		expect(
			decodeTelemetryTransport(padded.subarray(7, 7 + bytes.byteLength)),
		).toEqual(fixture.expected);
		expect(decodeTelemetryTransport(metadataEnvelope("{}"))).toEqual({
			imu: [],
			quaternions: [],
			stabilizationTargets: [],
			currentOrientations: [],
			magnetometer: [],
		});
	});

	it("rejects malformed headers, versions, counts, lengths, JSON and UTF-8", () => {
		const bytes = fixtureBytes();
		for (const length of [0, 3, 39, bytes.byteLength - 1]) {
			expect(() =>
				decodeTelemetryTransport(bytes.subarray(0, length)),
			).toThrow();
		}
		for (const [offset, value] of [
			[0, 0],
			[4, 2],
			[8, 0],
			[16, 255],
			[20, 255],
		]) {
			const changed = bytes.slice();
			changed[offset] = value;
			expect(() => decodeTelemetryTransport(changed)).toThrow();
		}
		const trailing = new Uint8Array(bytes.byteLength + 1);
		trailing.set(bytes);
		expect(() => decodeTelemetryTransport(trailing)).toThrow();
		new DataView(trailing.buffer).setBigUint64(
			8,
			BigInt(trailing.byteLength),
			true,
		);
		expect(() => decodeTelemetryTransport(trailing)).toThrow();
		for (const value of [33, 255]) {
			const changed = bytes.slice();
			changed[40] = value;
			expect(() => decodeTelemetryTransport(changed)).toThrow();
		}
		for (const json of ["[]", "null", '{"imu":[{}]}', '{"quaternions":null}']) {
			expect(() => decodeTelemetryTransport(metadataEnvelope(json))).toThrow();
		}
	});

	it("rejects unsafe binary and metadata timestamps instead of rounding", () => {
		for (const value of [
			9007199254740992n,
			-9007199254740992n,
			9223372036854775807n,
			-9223372036854775808n,
		]) {
			const bytes = fixtureBytes();
			const view = new DataView(bytes.buffer);
			const start = 40 + view.getUint32(16, true);
			for (const offset of [0, 56, 96, 136, 176]) {
				const changed = bytes.slice();
				new DataView(changed.buffer).setBigInt64(start + offset, value, true);
				expect(() => decodeTelemetryTransport(changed)).toThrow(/safe integer/);
			}
		}
		for (const name of ["gps", "exposure", "frameExposure"]) {
			for (const value of ["9007199254740992", "-9007199254740992", "1.5"]) {
				expect(() =>
					decodeTelemetryTransport(
						metadataEnvelope(
							`{"${name}":[{"timestamp_us":${value},"frame_index":0}]}`,
						),
					),
				).toThrow(/safe integer/);
			}
		}
		expect(() =>
			decodeTelemetryTransport(
				metadataEnvelope(
					'{"frameExposure":[{"timestamp_us":0,"frame_index":9007199254740992}]}',
				),
			),
		).toThrow(/safe integer/);
	});

	it("round-trips compact track records without f32 precision loss", () => {
		const samples = [
			{
				timestamp_us: -123,
				gyro: [0.1, -0, Number.MIN_VALUE] as [number, number, number],
				accel: [Infinity, -Infinity, NaN] as [number, number, number],
			},
		];
		const encoded = encodeTelemetryTrack("imu", samples);
		expect(encoded.bytes.byteLength).toBe(56);
		const decoded = decodeTelemetryTrack("imu", encoded);
		expect(decoded).toEqual(samples);
		expect(Object.is(decoded[0].gyro[1], -0)).toBe(true);
		expect(() =>
			encodeTelemetryTrack("imu", [
				{ ...samples[0], timestamp_us: Number.MAX_SAFE_INTEGER + 1 },
			]),
		).toThrow(/safe integer/);
		expect(() =>
			decodeTelemetryTrack("imu", { ...encoded, count: 2 }),
		).toThrow();
		expect(() => compactTelemetryTrack("imu", new Uint8Array(55))).toThrow();
	});
});
