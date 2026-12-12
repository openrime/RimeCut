import type {
	MediaTelemetry,
	ImuSample,
	QuaternionSample,
	MagnetometerSample,
	GpsPoint,
	ExposureSample,
} from "./types";
import {
	binaryTrackNames,
	telemetryTrackStrides,
	compactTelemetryTrack,
	decodeTelemetryTrack,
	encodeTelemetryTrack,
	parseTelemetryTransport,
	type BinaryTrackName,
	type CompactTelemetryTrack,
} from "./transport";

type BinaryTracks = Required<Pick<MediaTelemetry, BinaryTrackName>>;

const DB_NAME = "rimecut-telemetry";
const DB_VERSION = 9; // bounded high-rate chunk records
const STORE_CHUNKS = "track-chunks";
const MAX_BLOCK_BYTES = 1_048_576;

const STORE_META = "meta";
const STORE_GPS = "gps";
const STORE_EXPOSURE = "exposure";
const TRACK_STORES: Record<BinaryTrackName, string> = {
	imu: "imu",
	quaternions: "quaternions",
	stabilizationTargets: "stabilization-targets",
	currentOrientations: "current-orientations",
	magnetometer: "magnetometer",
};
const STORES = [
	STORE_CHUNKS,
	STORE_META,
	STORE_GPS,
	STORE_EXPOSURE,
	...Object.values(TRACK_STORES),
];

export interface TelemetryMeta
	extends Omit<MediaTelemetry, BinaryTrackName | "gps" | "exposure"> {
	assetId: string;
	/** Host cache identity, not parser telemetry. */
	sourceFingerprint?: string;
	hasImu: boolean;
	hasGps: boolean;
	hasExposure: boolean;
	hasQuaternions: boolean;
	hasStabilizationTargets: boolean;
	hasCurrentOrientations: boolean;
	hasLens: boolean;
	hasMagnetometer?: boolean;
}

function openDb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const req = indexedDB.open(DB_NAME, DB_VERSION);
		req.onupgradeneeded = () => {
			const db = req.result;
			for (const store of STORES) {
				if (!db.objectStoreNames.contains(store)) {
					if (store === STORE_CHUNKS) {
						const chunks = db.createObjectStore(store, {
							keyPath: ["assetId", "track", "index"],
						});
						chunks.createIndex("assetId", "assetId");
					} else
						db.createObjectStore(
							store,
							store === STORE_META ? { keyPath: "assetId" } : undefined,
						);
				}
			}
		};
		req.onsuccess = () => {
			const db = req.result;
			db.onversionchange = () => db.close();
			resolve(db);
		};
		req.onerror = () => reject(req.error);
	});
}

function requireAssetId(assetId: string): void {
	if (!assetId) throw new Error("Telemetry storage requires an asset id");
}

function checkAborted(signal?: AbortSignal): void {
	if (signal?.aborted)
		throw (
			signal.reason ??
			new DOMException("Telemetry storage cancelled", "AbortError")
		);
}

async function readStore<T>(
	store: string,
	assetId: string,
): Promise<T | undefined> {
	requireAssetId(assetId);
	const db = await openDb();
	try {
		return await new Promise<T | undefined>((resolve, reject) => {
			const tx = db.transaction(store, "readonly");
			const req = tx.objectStore(store).get(assetId);
			tx.oncomplete = () => resolve(req.result as T | undefined);
			tx.onabort = () =>
				reject(tx.error ?? new Error("Telemetry lookup aborted"));
		});
	} finally {
		db.close();
	}
}

type Records = Map<string, unknown>;
interface ChunkManifest {
	version: 2;
	count: number;
	chunkCount: number;
}
type Chunks = Map<BinaryTrackName, CompactTelemetryTrack[]>;

function addChunks(
	records: Records,
	chunks: Chunks,
	name: BinaryTrackName,
	blocks: CompactTelemetryTrack[],
): void {
	if (!blocks.length) return;
	chunks.set(name, blocks);
	records.set(TRACK_STORES[name], {
		version: 2,
		count: blocks.reduce((sum, block) => sum + block.count, 0),
		chunkCount: blocks.length,
	} satisfies ChunkManifest);
}

function metadata(
	telemetry: MediaTelemetry,
	assetId: string,
	counts: Record<BinaryTrackName, number>,
): TelemetryMeta {
	const {
		imu: _imu,
		quaternions: _quaternions,
		stabilizationTargets: _targets,
		currentOrientations: _current,
		magnetometer: _magnetometer,
		gps,
		exposure,
		...fields
	} = telemetry;
	return {
		...fields,
		assetId,
		hasImu: counts.imu > 0,
		hasGps: (gps?.length ?? 0) > 0,
		hasExposure: (exposure?.length ?? 0) > 0,
		hasQuaternions: counts.quaternions > 0,
		hasStabilizationTargets: counts.stabilizationTargets > 0,
		hasCurrentOrientations: counts.currentOrientations > 0,
		hasMagnetometer: counts.magnetometer > 0,
		hasLens: telemetry.lens != null,
	};
}

function addSmallTracks(records: Records, telemetry: MediaTelemetry): void {
	if (telemetry.gps?.length) records.set(STORE_GPS, telemetry.gps);
	if (telemetry.exposure?.length)
		records.set(STORE_EXPOSURE, telemetry.exposure);
}

async function replaceRecords(
	assetId: string,
	records: Records,
	signal?: AbortSignal,
	chunks: Chunks = new Map(),
): Promise<void> {
	checkAborted(signal);
	const db = await openDb();
	try {
		checkAborted(signal);
		await new Promise<void>((resolve, reject) => {
			const tx = db.transaction(STORES, "readwrite");
			const cancel = () => {
				try {
					tx.abort();
				} catch {
					/* A committed transaction cannot be cancelled. */
				}
			};
			const cleanup = () => signal?.removeEventListener("abort", cancel);
			tx.oncomplete = () => {
				cleanup();
				resolve();
			};
			tx.onabort = () => {
				cleanup();
				reject(
					signal?.aborted
						? (signal.reason ??
								new DOMException("Telemetry storage cancelled", "AbortError"))
						: (tx.error ?? new Error("Telemetry write aborted")),
				);
			};
			signal?.addEventListener("abort", cancel, { once: true });
			try {
				// Delete old chunks before inserting replacements, within the same transaction.
				const chunkStore = tx.objectStore(STORE_CHUNKS);
				const cursor = chunkStore.index("assetId").openCursor(assetId);
				cursor.onsuccess = () => {
					if (cursor.result) {
						cursor.result.delete();
						cursor.result.continue();
					} else {
						for (const [track, blocks] of chunks) {
							for (let index = 0; index < blocks.length; index++) {
								chunkStore.put({ ...blocks[index], assetId, track, index });
							}
						}
					}
				};
				for (const store of STORES) {
					if (store === STORE_CHUNKS) continue;
					const objectStore = tx.objectStore(store);
					if (!records.has(store)) objectStore.delete(assetId);
					else if (store === STORE_META) objectStore.put(records.get(store));
					else objectStore.put(records.get(store), assetId);
				}
			} catch (error) {
				cleanup();
				cancel();
				reject(error);
			}
		});
	} finally {
		db.close();
	}
}

export async function storeTelemetry(
	assetId: string,
	telemetry: MediaTelemetry,
	signal?: AbortSignal,
): Promise<void> {
	requireAssetId(assetId);
	checkAborted(signal);
	const records: Records = new Map();
	const chunks: Chunks = new Map();
	const counts = {} as Record<BinaryTrackName, number>;
	for (const name of binaryTrackNames) {
		const samples = telemetry[name];
		counts[name] = samples?.length ?? 0;
		if (samples?.length) {
			const blockSamples = Math.floor(
				MAX_BLOCK_BYTES / telemetryTrackStrides[name],
			);
			const blocks: CompactTelemetryTrack[] = [];
			for (let offset = 0; offset < samples.length; offset += blockSamples) {
				blocks.push(
					encodeTelemetryTrack(
						name,
						samples.slice(offset, offset + blockSamples),
					),
				);
			}
			addChunks(records, chunks, name, blocks);
		}
	}
	addSmallTracks(records, telemetry);
	records.set(STORE_META, metadata(telemetry, assetId, counts));
	await replaceRecords(assetId, records, signal, chunks);
}

/** Persist native bytes without allocating high-rate sample objects. */
export async function storeTelemetryTransport(
	assetId: string,
	bytes: Uint8Array,
	signal?: AbortSignal,
	sourceFingerprint?: string,
): Promise<void> {
	requireAssetId(assetId);
	checkAborted(signal);
	const { metadata: fields, tracks } = parseTelemetryTransport(bytes);
	const records: Records = new Map();
	const chunks: Chunks = new Map();
	const counts = {} as Record<BinaryTrackName, number>;
	for (const name of binaryTrackNames) {
		const bytes = tracks[name];
		counts[name] = bytes.byteLength / telemetryTrackStrides[name];
		const blockBytes =
			Math.floor(MAX_BLOCK_BYTES / telemetryTrackStrides[name]) *
			telemetryTrackStrides[name];
		const blocks: CompactTelemetryTrack[] = [];
		for (let offset = 0; offset < bytes.byteLength; offset += blockBytes) {
			blocks.push(
				compactTelemetryTrack(
					name,
					bytes.subarray(offset, offset + blockBytes),
				),
			);
		}
		addChunks(records, chunks, name, blocks);
	}
	addSmallTracks(records, fields);
	records.set(STORE_META, {
		...metadata(fields, assetId, counts),
		sourceFingerprint,
	});
	await replaceRecords(assetId, records, signal, chunks);
}

export async function loadTelemetryMeta(
	assetId: string,
): Promise<TelemetryMeta | undefined> {
	return readStore<TelemetryMeta>(STORE_META, assetId);
}

async function loadTrack<N extends BinaryTrackName>(
	name: N,
	assetId: string,
): Promise<BinaryTracks[N] | undefined> {
	requireAssetId(assetId);
	const db = await openDb();
	try {
		return await new Promise<BinaryTracks[N] | undefined>((resolve, reject) => {
			// A single snapshot prevents replacement racing manifest/chunk reads.
			const tx = db.transaction([TRACK_STORES[name], STORE_CHUNKS], "readonly");
			let result: BinaryTracks[N] | undefined;
			let failure: unknown;
			const req = tx.objectStore(TRACK_STORES[name]).get(assetId);
			req.onsuccess = () => {
				try {
					const record = req.result as
						| CompactTelemetryTrack
						| ChunkManifest
						| BinaryTracks[N]
						| undefined;
					if (record === undefined) return;
					if (Array.isArray(record)) {
						result = record as BinaryTracks[N];
						return;
					}
					if (record.version === 1) {
						result = decodeTelemetryTrack(name, record);
						return;
					}
					if (
						record.version !== 2 ||
						!Number.isSafeInteger(record.chunkCount) ||
						record.chunkCount <= 0 ||
						!Number.isSafeInteger(record.count) ||
						record.count <= 0
					)
						throw new Error("Invalid telemetry chunk manifest");
					result = [] as unknown as BinaryTracks[N];
					for (let index = 0; index < record.chunkCount; index++) {
						const block = tx
							.objectStore(STORE_CHUNKS)
							.get([assetId, name, index]);
						block.onsuccess = () => {
							try {
								if (
									!block.result ||
									block.result.bytes.byteLength > MAX_BLOCK_BYTES
								)
									throw new Error("Invalid telemetry chunk");
								const samples = decodeTelemetryTrack(name, block.result);
								for (const sample of samples) result?.push(sample as never);
							} catch (error) {
								failure = error;
								tx.abort();
							}
						};
					}
					tx.oncomplete = () =>
						result?.length === record.count
							? resolve(result)
							: reject(new Error("Telemetry chunk count mismatch"));
				} catch (error) {
					failure = error;
					tx.abort();
				}
			};
			tx.oncomplete = () => (failure ? reject(failure) : resolve(result));
			tx.onabort = () =>
				reject(failure ?? tx.error ?? new Error("Telemetry lookup aborted"));
		});
	} finally {
		db.close();
	}
}

export async function loadImuSamples(
	assetId: string,
): Promise<ImuSample[] | undefined> {
	return loadTrack("imu", assetId);
}

export async function loadGpsTrack(
	assetId: string,
): Promise<GpsPoint[] | undefined> {
	return readStore<GpsPoint[]>(STORE_GPS, assetId);
}

export async function loadExposureTrack(
	assetId: string,
): Promise<ExposureSample[] | undefined> {
	return readStore<ExposureSample[]>(STORE_EXPOSURE, assetId);
}

export async function loadQuaternions(
	assetId: string,
): Promise<QuaternionSample[] | undefined> {
	return loadTrack("quaternions", assetId);
}

export async function loadStabilizationTargets(
	assetId: string,
): Promise<QuaternionSample[] | undefined> {
	return loadTrack("stabilizationTargets", assetId);
}

export async function loadCurrentOrientations(
	assetId: string,
): Promise<QuaternionSample[] | undefined> {
	return loadTrack("currentOrientations", assetId);
}

export async function loadMagnetometerSamples(
	assetId: string,
): Promise<MagnetometerSample[] | undefined> {
	return loadTrack("magnetometer", assetId);
}

export async function deleteTelemetry(
	assetId: string,
	signal?: AbortSignal,
): Promise<void> {
	requireAssetId(assetId);
	await replaceRecords(assetId, new Map(), signal);
}
