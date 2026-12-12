import type {
	TrackedPoint,
	TrackerUpdate,
	TrackingFrameResult,
} from "@rimecut/tracking-contract";

export type NormalizedTrackerUpdate = Readonly<{
	lost: boolean;
	result: TrackingFrameResult;
}>;

/** YOLO region tracking is active when a current bounding box exists. */
export function isActiveRegionTrackingResult(
	result: TrackingFrameResult | null,
): result is TrackingFrameResult & { bbox: [number, number, number, number] } {
	return result?.bbox !== undefined;
}

/**
 * Converts a provider update into the framework's persisted result shape.
 * Point trackers report loss through point statuses; bbox trackers legitimately
 * return no points, so an empty point list alone is not a lost ROI.
 */
export function normalizeTrackerUpdate(
	update: TrackerUpdate,
): NormalizedTrackerUpdate {
	const points = update.points ?? [];
	const pointTrackerLost =
		update.bbox === undefined &&
		(points.length === 0 || points.every((point) => point.status !== 0));

	return {
		lost: update.lost === true || pointTrackerLost,
		result: {
			frame: update.frame,
			time: update.time,
			points: points as TrackedPoint[],
			bbox: update.bbox
				? [
						update.bbox.x,
						update.bbox.y,
						update.bbox.x + update.bbox.width,
						update.bbox.y + update.bbox.height,
					]
				: undefined,
			classLabel: update.classLabel,
		},
	};
}
