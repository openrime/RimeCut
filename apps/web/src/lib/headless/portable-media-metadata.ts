import { encodeVideoFrameTimes } from "@rimecut/media-telemetry";
import type { VideoFrameTimes } from "@rimecut/media-telemetry";
import type { MediaAsset } from "@/lib/media/types";

const PORTABLE_MEDIA_METADATA_KEYS = [
	"name",
	"type",
	"videoCodec",
	"size",
	"lastModified",
	"width",
	"height",
	"dimensionSpace",
	"duration",
	"fps",
	"hasAudio",
	"rotation",
	"panoramic",
	"onlinePanoramaCalibration",
	"gyro",
	"gps",
	"telemetryStatus",
	"telemetryFingerprint",
	"telemetryError",
	"audio",
	"decodeStrategy",
] as const;

export function portableMediaMetadata(
	asset: MediaAsset,
): Readonly<Record<string, unknown>> {
	const metadata: Record<string, unknown> = {};
	for (const key of PORTABLE_MEDIA_METADATA_KEYS) {
		const value = asset[key];
		if (value !== undefined) metadata[key] = structuredClone(value);
	}
	// Legacy arrays must not be duplicated across document/resource Session IPC.
	const gyro = metadata.gyro as
		| { videoFrameTimesUs?: VideoFrameTimes }
		| undefined;
	if (Array.isArray(gyro?.videoFrameTimesUs)) {
		gyro.videoFrameTimesUs = encodeVideoFrameTimes(gyro.videoFrameTimesUs);
	}
	return metadata;
}
