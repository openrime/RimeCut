import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { IDBFactory, IDBObjectStore as FakeObjectStore } from "fake-indexeddb";
import fixture from "../../../../rust/crates/media-telemetry-types/tests/fixtures/transport-v1.json";
import { encodeTelemetryTrack } from "../transport";
import {
	deleteTelemetry,
	loadCurrentOrientations,
	loadExposureTrack,
	loadGpsTrack,
	loadImuSamples,
	loadMagnetometerSamples,
	loadQuaternions,
	loadStabilizationTargets,
	loadTelemetryMeta,
	storeTelemetry,
	storeTelemetryTransport,
} from "../storage";

let factory: IDBFactory;
let originalIndexedDB: PropertyDescriptor | undefined;

beforeEach(() => {
	originalIndexedDB = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
	factory = new IDBFactory();
	Object.defineProperty(globalThis, "indexedDB", {
		configurable: true,
		writable: true,
		value: factory,
	});
});

afterEach(() => {
	if (originalIndexedDB)
		Object.defineProperty(globalThis, "indexedDB", originalIndexedDB);
	else Reflect.deleteProperty(globalThis, "indexedDB");
});

function fixtureBytes(): Uint8Array {
	return Uint8Array.from(fixture.hex.match(/../g)!, (byte) =>
		Number.parseInt(byte, 16),
	);
}

async function openDatabase(version = 9): Promise<IDBDatabase> {
	const { promise, resolve, reject } = Promise.withResolvers<IDBDatabase>();
	const request = factory.open("rimecut-telemetry", version);
	request.onsuccess = () => resolve(request.result);
	request.onerror = () => reject(request.error);
	return promise;
}

async function rawTrack(
	store: string,
	key: IDBValidKey = "asset",
): Promise<unknown> {
	const db = await openDatabase();
	try {
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		const tx = db.transaction(store, "readonly");
		const request = tx.objectStore(store).get(key);
		tx.oncomplete = () => resolve(request.result);
		tx.onabort = () => reject(tx.error);
		return await promise;
	} finally {
		db.close();
	}
}

describe("chunked telemetry persistence", () => {
	it("roundtrips bounded stride-aligned chunks and removes stale chunks for empty replacement", async () => {
		const samples = Array.from({ length: 20_000 }, (_, index) => ({
			timestamp_us: index,
			gyro: [index, 2, 3] as [number, number, number],
			accel: [4, 5, 6] as [number, number, number],
		}));
		await storeTelemetry("asset", { imu: samples });
		expect(await loadImuSamples("asset")).toEqual(samples);
		const db = await openDatabase();
		try {
			const tx = db.transaction("track-chunks", "readonly");
			const req = tx.objectStore("track-chunks").getAll();
			const chunks = await new Promise<Array<{ bytes: ArrayBuffer }>>(
				(resolve, reject) => {
					req.onsuccess = () => resolve(req.result);
					req.onerror = () => reject(req.error);
				},
			);
			expect(chunks.length).toBeGreaterThan(1);
			for (const chunk of chunks) {
				expect(chunk.bytes.byteLength).toBeLessThanOrEqual(1_048_576);
				expect(chunk.bytes.byteLength % 56).toBe(0);
			}
		} finally {
			db.close();
		}
		// The native path also splits a borrowed full transport track into bounded blocks.
		const encoded = encodeTelemetryTrack("imu", samples);
		const bytes = new Uint8Array(42 + encoded.bytes.byteLength);
		bytes.set([82, 77, 84, 49]);
		const view = new DataView(bytes.buffer);
		view.setUint32(4, 1, true);
		view.setBigUint64(8, BigInt(bytes.byteLength), true);
		view.setUint32(16, 2, true);
		view.setUint32(20, samples.length, true);
		bytes.set(new TextEncoder().encode("{}"), 40);
		bytes.set(new Uint8Array(encoded.bytes), 42);
		await storeTelemetryTransport("asset", bytes);
		expect(await loadImuSamples("asset")).toEqual(samples);
		expect(await rawTrack("imu")).toEqual({
			version: 2,
			count: samples.length,
			chunkCount: 2,
		});
		await storeTelemetry("asset", { imu: [] });
		expect(await loadImuSamples("asset")).toBeUndefined();
		const emptyDb = await openDatabase();
		try {
			const tx = emptyDb.transaction("track-chunks", "readonly");
			const req = tx.objectStore("track-chunks").getAll();
			expect(
				await new Promise<unknown[]>((resolve) => {
					req.onsuccess = () => resolve(req.result);
				}),
			).toHaveLength(0);
		} finally {
			emptyDb.close();
		}
	});

	it("stores native tracks compactly and restores the existing object APIs", async () => {
		await storeTelemetryTransport(
			"asset",
			fixtureBytes(),
			undefined,
			"source:identity:123",
		);
		const meta = await loadTelemetryMeta("asset");
		const {
			imu,
			quaternions,
			stabilizationTargets,
			currentOrientations,
			magnetometer,
			gps,
			exposure,
			...fields
		} = fixture.expected;
		expect(meta).toEqual({
			...fields,
			assetId: "asset",
			sourceFingerprint: "source:identity:123",
			hasImu: true,
			hasGps: true,
			hasExposure: true,
			hasQuaternions: true,
			hasStabilizationTargets: true,
			hasCurrentOrientations: true,
			hasLens: true,
			hasMagnetometer: true,
		});
		expect(await loadImuSamples("asset")).toEqual(imu);
		expect(await loadQuaternions("asset")).toEqual(quaternions);
		expect(await loadStabilizationTargets("asset")).toEqual(
			stabilizationTargets,
		);
		expect(await loadCurrentOrientations("asset")).toEqual(currentOrientations);
		expect(await loadMagnetometerSamples("asset")).toEqual(magnetometer);
		expect(await loadGpsTrack("asset")).toEqual(gps);
		expect(await loadExposureTrack("asset")).toEqual(exposure);
		expect(await rawTrack("imu")).toEqual({
			version: 2,
			count: 1,
			chunkCount: 1,
		});
		const stored = (await rawTrack("track-chunks", ["asset", "imu", 0])) as {
			bytes: ArrayBuffer;
		};
		expect(stored.bytes).toBeInstanceOf(ArrayBuffer);
		expect(stored.bytes.byteLength).toBe(56);
		// Independent buffers prevent a caller from mutating already committed data.
		const samples = await loadImuSamples("asset");
		if (samples?.[0]) samples[0].gyro[0] = 99;
		expect((await loadImuSamples("asset"))?.[0].gyro[0]).toBe(0.1);
	});

	it("compacts object writes and atomically removes stale tracks on replacement and delete", async () => {
		await storeTelemetry("asset", {
			imu: [
				{
					timestamp_us: -50,
					gyro: [0.1, -0, Number.MIN_VALUE],
					accel: [1, 2, 3],
				},
			],
		});
		expect(Array.isArray(await rawTrack("imu"))).toBe(false);
		expect((await loadImuSamples("asset"))?.[0].timestamp_us).toBe(-50);
		await storeTelemetryTransport("asset", fixtureBytes());
		await storeTelemetry("asset", { cameraBrand: "replacement" });
		expect((await loadTelemetryMeta("asset"))?.hasImu).toBe(false);
		expect(
			(await loadTelemetryMeta("asset"))?.sourceFingerprint,
		).toBeUndefined();
		for (const load of [
			loadImuSamples,
			loadQuaternions,
			loadStabilizationTargets,
			loadCurrentOrientations,
			loadMagnetometerSamples,
			loadGpsTrack,
			loadExposureTrack,
		]) {
			expect(await load("asset")).toBeUndefined();
		}
		await storeTelemetryTransport("asset", fixtureBytes());
		const cancelled = new AbortController();
		cancelled.abort(new Error("cancel delete"));
		await expect(deleteTelemetry("asset", cancelled.signal)).rejects.toThrow(
			"cancel delete",
		);
		expect(await loadTelemetryMeta("asset")).toBeDefined();
		await deleteTelemetry("asset");
		for (const store of [
			"meta",
			"imu",
			"quaternions",
			"stabilization-targets",
			"current-orientations",
			"magnetometer",
			"gps",
			"exposure",
		]) {
			expect(await rawTrack(store)).toBeUndefined();
		}
	});

	it("preserves the previous complete snapshot when cancelled before or during commit", async () => {
		await storeTelemetry("asset", {
			cameraBrand: "original",
			imu: [{ timestamp_us: 1, gyro: [1, 2, 3], accel: [4, 5, 6] }],
		});
		const before = await loadTelemetryMeta("asset");
		const controller = new AbortController();
		const reason = new Error("cancel telemetry import");
		controller.abort(reason);
		await expect(
			storeTelemetryTransport(
				"asset",
				fixtureBytes(),
				controller.signal,
				"new-source",
			),
		).rejects.toBe(reason);
		expect(await loadTelemetryMeta("asset")).toEqual(before);

		const inflight = new AbortController();
		const originalPut = FakeObjectStore.prototype.put;
		const spy = spyOn(FakeObjectStore.prototype, "put").mockImplementation(
			function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
				const request =
					key === undefined
						? originalPut.call(this, value)
						: originalPut.call(this, value, key);
				if (this.name === "track-chunks")
					request.addEventListener("success", () => inflight.abort(reason), {
						once: true,
					});
				return request;
			},
		);
		try {
			await expect(
				storeTelemetryTransport(
					"asset",
					fixtureBytes(),
					inflight.signal,
					"new-source",
				),
			).rejects.toBe(reason);
		} finally {
			spy.mockRestore();
		}
		expect(await loadTelemetryMeta("asset")).toEqual(before);
		expect(await loadImuSamples("asset")).toEqual([
			{ timestamp_us: 1, gyro: [1, 2, 3], accel: [4, 5, 6] },
		]);
		expect(await loadQuaternions("asset")).toBeUndefined();
		expect(
			await rawTrack("track-chunks", ["asset", "quaternions", 0]),
		).toBeUndefined();
		expect(await rawTrack("imu")).toEqual({
			version: 2,
			count: 1,
			chunkCount: 1,
		});
	});

	it("reads version-seven object arrays without discarding them during the schema upgrade", async () => {
		const { promise, resolve, reject } = Promise.withResolvers<IDBDatabase>();
		const request = factory.open("rimecut-telemetry", 7);
		request.onupgradeneeded = () => {
			const db = request.result;
			db.createObjectStore("meta", { keyPath: "assetId" });
			for (const store of [
				"imu",
				"gps",
				"exposure",
				"quaternions",
				"stabilization-targets",
				"current-orientations",
			])
				db.createObjectStore(store);
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
		const db = await promise;
		const {
			promise: committed,
			resolve: complete,
			reject: fail,
		} = Promise.withResolvers<void>();
		const tx = db.transaction("imu", "readwrite");
		const legacy = [{ timestamp_us: -500, gyro: [1, 2, 3], accel: [4, 5, 6] }];
		tx.objectStore("imu").put(legacy, "legacy");
		tx.oncomplete = () => complete();
		tx.onabort = () => fail(tx.error);
		await committed;
		db.close();
		expect(await loadImuSamples("legacy")).toEqual(legacy);
		await storeTelemetry("legacy", {
			imu: [{ timestamp_us: 1, gyro: [4, 5, 6], accel: [7, 8, 9] }],
		});
		expect(await rawTrack("imu", "legacy")).toEqual({
			version: 2,
			count: 1,
			chunkCount: 1,
		});
	});

	it("reads version-eight contiguous compact records and migrates them on replacement", async () => {
		const request = factory.open("rimecut-telemetry", 8);
		request.onupgradeneeded = () => {
			request.result.createObjectStore("imu");
		};
		const db = await new Promise<IDBDatabase>((resolve, reject) => {
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
		const samples = [
			{
				timestamp_us: -20,
				gyro: [1, 2, 3] as [number, number, number],
				accel: [4, 5, 6] as [number, number, number],
			},
		];
		const tx = db.transaction("imu", "readwrite");
		tx.objectStore("imu").put(encodeTelemetryTrack("imu", samples), "legacy");
		await new Promise<void>((resolve, reject) => {
			tx.oncomplete = () => resolve();
			tx.onabort = () => reject(tx.error);
		});
		db.close();
		expect(await loadImuSamples("legacy")).toEqual(samples);
		await storeTelemetry("legacy", { imu: samples });
		expect(await rawTrack("imu", "legacy")).toEqual({
			version: 2,
			count: 1,
			chunkCount: 1,
		});
		expect(await loadImuSamples("legacy")).toEqual(samples);
		await deleteTelemetry("legacy");
		expect(
			await rawTrack("track-chunks", ["legacy", "imu", 0]),
		).toBeUndefined();
	});

	it("rejects bad keys and invalid transport before replacing persisted metadata", async () => {
		await storeTelemetry("asset", { cameraBrand: "original" });
		await expect(storeTelemetry("", {})).rejects.toThrow(/asset id/);
		await expect(loadImuSamples("")).rejects.toThrow(/asset id/);
		await expect(deleteTelemetry("")).rejects.toThrow(/asset id/);
		await expect(
			storeTelemetryTransport("asset", new Uint8Array(40)),
		).rejects.toThrow();
		expect((await loadTelemetryMeta("asset"))?.cameraBrand).toBe("original");
	});
});
