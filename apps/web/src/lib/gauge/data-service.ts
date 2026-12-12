import type { GaugeChannel } from "@rimecut/media-telemetry";
import {
	deriveTelemetryChannels,
	loadGpsTrack,
	loadQuaternions,
	loadTelemetryMeta,
	sampleChannel,
	type MediaTelemetry,
} from "@rimecut/media-telemetry";
import type { TelemetryChannelProvider } from "./capability";

/**
 * GaugeDataService (design doc §7): loads the A-source channel snapshot
 * for an asset — IndexedDB telemetry → derived baseline channels →
 * capability provider merge (premium private formats). Snapshots are
 * immutable and cached per asset. Failure semantics (§6.4): missing
 * telemetry → empty channel set; a throwing provider degrades to the
 * baseline with a warning; never a throw out of loading.
 */

type StoreLookup = (
	store: "meta" | "gps" | "quaternions",
	assetId: string,
) => Promise<unknown>;

interface ChannelSnapshot {
	channels: readonly GaugeChannel[];
}

const snapshotCache = new Map<string, ChannelSnapshot>();
const pendingLoads = new Map<string, Promise<readonly GaugeChannel[]>>();

/**
 * Empty-result negative cache with TTL. Caching an empty snapshot
 * FOREVER pins the placeholder when telemetry lands slightly later
 * (import probe race); NOT caching it at all made every render frame
 * re-open IndexedDB for telemetry-less assets — the per-frame IO storm
 * that froze playback seeks. A short TTL reconciles both: at most one
 * retry per asset per window.
 */
const EMPTY_SNAPSHOT_TTL_MS = 2_000;
const emptySnapshotAt = new Map<string, number>();

function isNegativeCached(assetId: string): boolean {
	const at = emptySnapshotAt.get(assetId);
	if (at === undefined) return false;
	if (Date.now() - at >= EMPTY_SNAPSHOT_TTL_MS) {
		emptySnapshotAt.delete(assetId);
		return false;
	}
	return true;
}

/**
 * Load (or return the cached) A-source channel snapshot for an asset.
 * B-source view channels are built separately per element from movement
 * data (channels-movement.ts) and never touch this cache. Concurrent
 * callers share one in-flight load; empty results are negative-cached
 * briefly instead of being re-read every frame.
 */
export async function loadGaugeChannels({
	assetId,
	lookupStores,
	provider,
}: {
	assetId: string;
	lookupStores: StoreLookup;
	provider?: TelemetryChannelProvider;
}): Promise<readonly GaugeChannel[]> {
	const cached = snapshotCache.get(assetId);
	if (cached) {
		return cached.channels;
	}
	if (isNegativeCached(assetId)) {
		return [];
	}
	const pending = pendingLoads.get(assetId);
	if (pending) {
		return pending;
	}
	const load: Promise<readonly GaugeChannel[]> = deriveAssetChannels({
		assetId,
		lookupStores,
		provider,
	})
		.then(
			(channels) => {
				if (pendingLoads.get(assetId) !== load) return [];
				if (channels.length > 0) {
					snapshotCache.set(assetId, { channels });
				} else {
					emptySnapshotAt.set(assetId, Date.now());
				}
				return channels;
			},
			(error) => {
				if (pendingLoads.get(assetId) !== load) return [];
				// A failed read (IndexedDB unavailable, corrupt entry) must
				// also negative-cache: otherwise render frames re-throw the
				// load loop every frame. Same TTL as empty results.
				emptySnapshotAt.set(assetId, Date.now());
				throw error;
			},
		)
		.finally(() => {
			if (pendingLoads.get(assetId) === load) pendingLoads.delete(assetId);
		});
	pendingLoads.set(assetId, load);
	return load;
}

/**
 * Synchronous cache peek for render paths: preview rebuilds the render
 * tree on every timeline edit, so GaugeNode instances are recreated and
 * cannot carry load state. Nodes call peekGaugeChannels each resolve;
 * when null they kick off ensureGaugeChannels and render the
 * placeholder frame until the snapshot lands.
 *
 * Returns an EMPTY array while the asset is negative-cached (known no
 * telemetry, TTL window): nodes treat it as "no A channels" without
 * kicking another load — this is what keeps telemetry-less assets from
 * re-opening IndexedDB every frame during playback.
 */
export function peekGaugeChannels({
	assetId,
}: {
	assetId: string;
}): readonly GaugeChannel[] | null {
	const cached = snapshotCache.get(assetId);
	if (cached) return cached.channels;
	return isNegativeCached(assetId) ? [] : null;
}

/** Kick off (and await) loading if this asset is not cached yet. */
export async function ensureGaugeChannels({
	assetId,
}: {
	assetId: string;
}): Promise<readonly GaugeChannel[]> {
	const channels = await loadGaugeChannelsForAsset({ assetId });
	if (channels.length > 0) {
		notifySnapshotLoaded();
	}
	return channels;
}

let invalidatePreview: (() => void) | null = null;

/**
 * Host wiring: gauge A-source snapshots load asynchronously; when a
 * load completes after a frame was already composed (e.g. paused
 * preview), the new data only reaches the screen if something triggers
 * a re-render. The preview registers its renderer invalidate here.
 */
export function setGaugeSnapshotInvalidator(fn: (() => void) | null): void {
	invalidatePreview = fn;
}

function notifySnapshotLoaded(): void {
	try {
		invalidatePreview?.();
	} catch {
		// Best-effort: a throwing host hook must never break loading.
	}
}

/**
 * Production A-source loader: reads the telemetry IndexedDB through
 * `@rimecut/media-telemetry` and merges any capability provider
 * channels. Callers on the main thread pass the host capability
 * lookup; the export worker rebuilds equivalently from IndexedDB.
 */
export async function loadGaugeChannelsForAsset({
	assetId,
	provider,
}: {
	assetId: string;
	provider?: TelemetryChannelProvider;
}): Promise<readonly GaugeChannel[]> {
	return loadGaugeChannels({
		assetId,
		provider,
		lookupStores: async (store, id) => {
			if (store === "meta") return loadTelemetryMeta(id);
			if (store === "gps") return loadGpsTrack(id);
			return loadQuaternions(id);
		},
	});
}

async function deriveAssetChannels({
	assetId,
	lookupStores,
	provider,
}: {
	assetId: string;
	lookupStores: StoreLookup;
	provider?: TelemetryChannelProvider;
}): Promise<readonly GaugeChannel[]> {
	const [meta, gps, quaternions] = await Promise.all([
		lookupStores("meta", assetId),
		lookupStores("gps", assetId),
		lookupStores("quaternions", assetId),
	]);

	const hasGps = Array.isArray(gps) && gps.length > 0;
	const hasQuaternions = Array.isArray(quaternions) && quaternions.length > 0;
	if (!hasGps && !hasQuaternions) {
		// §6.4: no telemetry at all → no A channels, no throw.
		return [];
	}

	const metaRecord =
		meta && typeof meta === "object" ? (meta as Record<string, unknown>) : {};
	const telemetry = {
		gps: gps as MediaTelemetry["gps"],
		quaternions: quaternions as MediaTelemetry["quaternions"],
		gpsSamplingRateHz:
			typeof metaRecord.gpsSamplingRateHz === "number"
				? metaRecord.gpsSamplingRateHz
				: undefined,
		gpsTimeBase:
			metaRecord.gpsTimeBase === "source-video" ||
			metaRecord.gpsTimeBase === "unix"
				? metaRecord.gpsTimeBase
				: undefined,
	} satisfies MediaTelemetry;

	const baseline = deriveTelemetryChannels({ telemetry });
	if (!provider) {
		return baseline;
	}

	try {
		const provided = await provider.getChannels(assetId);
		if (provided.length === 0) {
			return baseline;
		}
		return mergeChannels({ baseline, provided });
	} catch (error) {
		// §6.4: one plugin's failure must not break the host.
		console.warn(
			"telemetry channel provider failed; using baseline channels",
			error,
		);
		return baseline;
	}
}

function mergeChannels({
	baseline,
	provided,
}: {
	baseline: readonly GaugeChannel[];
	provided: readonly GaugeChannel[];
}): readonly GaugeChannel[] {
	const byId: Record<string, GaugeChannel> = {};
	for (const channel of baseline) {
		byId[channel.id] = channel;
	}
	for (const channel of provided) {
		if (byId[channel.id]) {
			// Private formats are authoritative for their own fields (§5.1).
			console.warn(
				`telemetry channel id collision: provider "${channel.id}" overrides baseline`,
			);
		}
		byId[channel.id] = channel;
	}
	return Object.values(byId);
}

/** Drop both completed and in-flight snapshots when an asset's telemetry changes. */
export function invalidateGaugeChannels(assetId: string): void {
	snapshotCache.delete(assetId);
	emptySnapshotAt.delete(assetId);
	pendingLoads.delete(assetId);
	notifySnapshotLoaded();
}

/** Test seam: drop cached snapshots. */
export function clearGaugeChannelCache(): void {
	snapshotCache.clear();
	emptySnapshotAt.clear();
	pendingLoads.clear();
}

export { sampleChannel };
