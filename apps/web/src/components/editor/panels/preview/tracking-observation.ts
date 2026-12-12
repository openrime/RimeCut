export type TrackingObservation = Readonly<{
	frame: number;
	x: number;
	y: number;
	status: number;
}>;

export function observationDataAttributes(observation: TrackingObservation) {
	return {
		"data-tracking-observation-frame": observation.frame,
		"data-tracking-observation-x": Number.isFinite(observation.x)
			? observation.x
			: undefined,
		"data-tracking-observation-y": Number.isFinite(observation.y)
			? observation.y
			: undefined,
		"data-tracking-observation-status": observation.status,
	};
}
