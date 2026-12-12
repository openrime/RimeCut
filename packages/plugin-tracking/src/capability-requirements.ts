export type TrackingCapabilityId =
	| "compute.tracking.detect/v1"
	| "compute.tracking.track/v1";

export function resolveTrackingCapabilityRequirements(
	algorithmId: string,
): readonly TrackingCapabilityId[] {
	return algorithmId === "lk"
		? ["compute.tracking.track/v1"]
		: ["compute.tracking.detect/v1", "compute.tracking.track/v1"];
}
