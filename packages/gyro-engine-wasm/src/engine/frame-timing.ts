import {
	initializeVideoFrameTimes,
	decodeVideoFrameTimes,
} from "@rimecut/media-telemetry";
import type { GyroMetadata } from "../types";
import type { FrameTimestampAnchor } from "@rimecut/media-telemetry";

export function readoutCenterFraction(anchor: FrameTimestampAnchor): number {
	switch (anchor) {
		case "readout-start":
			return 0.5;
		case "readout-center":
			return 0;
		case "readout-end":
			return -0.5;
	}
}

export function frameReadoutCenterUs(
	timestampUs: number,
	readoutMs: number,
	anchor: FrameTimestampAnchor,
): number {
	return (
		timestampUs + Math.max(0, readoutMs) * 1000 * readoutCenterFraction(anchor)
	);
}

/** The existing WASM queries accept the end of the evaluated row interval. */
export function frameReadoutQueryUs(
	timestampUs: number,
	captureReadoutMs: number,
	evaluatedReadoutMs: number,
	anchor: FrameTimestampAnchor,
): number {
	return (
		frameReadoutCenterUs(timestampUs, captureReadoutMs, anchor) +
		Math.max(0, evaluatedReadoutMs) * 500
	);
}

export async function loadVideoFrameTimes(
	_assetId: string,
	metadata: GyroMetadata,
): Promise<Float64Array | undefined> {
	const times = metadata.videoFrameTimesUs;
	if (
		(!metadata.imuTimestampsVideoRelative && !metadata.frameTimestampAnchor) ||
		!times
	)
		return undefined;
	await initializeVideoFrameTimes();
	const decoded = decodeVideoFrameTimes(times);
	return decoded.length ? decoded : undefined;
}
