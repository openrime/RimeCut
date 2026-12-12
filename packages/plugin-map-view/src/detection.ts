import {
	extractTelemetry,
	getGpsMetadata,
	initializeNativeMediaPolicy,
	storeTelemetry,
} from "@rimecut/media-telemetry";
import type { MediaDetectionInfo } from "@rimecut/api";
import type { GpsMetadata } from "./types";

/**
 * Plugin media detector. Runs during video import (see
 * `apps/web/src/lib/media/processing.ts`).
 *
 * Returns:
 * - `undefined` — no GPS in the video; plugin becomes fully invisible for
 *   this asset (host writes nothing to `MediaAsset.gps`, `assetBadges` /
 *   `mediaTabExtensions` short-circuit, no map ever renders).
 * - `GpsMetadata` — track was extracted and persisted to IndexedDB;
 *   `MediaAsset.gps` now carries a compact summary the UI reads
 *   synchronously (badge, hasGps check).
 *
 * The full sample array (up to ~16k points) stays in
 * `@rimecut/media-telemetry`'s IndexedDB; the map view lazily loads it via
 * `loadGpsTrack(assetId)`.
 *
 * `extractTelemetry` is internally deduplicated per (name, size, mtime) — if
 * another mediaDetector fires first on the same file, we share its parse.
 */
export async function detectGpsTrack(
	info: MediaDetectionInfo,
): Promise<GpsMetadata | undefined> {
	if (info.mediaType !== "video" || !info.file) {
		// Silent — non-video assets always skip this detector.
		return undefined;
	}

	const telemetry = await extractTelemetry(info.file);
	if (!telemetry) return undefined;
	await initializeNativeMediaPolicy();
	const policy = getGpsMetadata({ telemetry, mediaId: info.id });
	if (!policy?.hasGps) return undefined;

	// Idempotent: mediaDetectors sharing the same telemetry blob (identical
	// IMU/quaternion data) end up as last-write-wins no-op. Wrap in try so
	// a storage failure never aborts import.
	try {
		await storeTelemetry(info.id, telemetry);
	} catch (err) {
		console.warn("[map-view] failed to store telemetry, continuing:", err);
	}
	return {
		hasGps: policy.hasGps,
		hasQuaternions: policy.hasQuaternions,
		sampleCount: policy.sampleCount,
		sampleRate: policy.sampleRate,
		bbox: policy.bbox,
		durationSec: policy.durationSec,
		cameraModel: telemetry.cameraModel,
		gpsDataRef: policy.gpsDataRef,
		...(policy.gpsTimeBase !== undefined && {
			gpsTimeBase: policy.gpsTimeBase,
		}),
	};
}
