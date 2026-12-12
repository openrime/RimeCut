import type { TrackingMethodResult } from "@rimecut/tracking-contract";

export interface YoloTrackResultInput {
	trackId: number;
	bbox: [number, number, number, number];
	score: number;
	classId: number;
}

export function buildYoloTrackingResult({
	frame,
	time,
	track,
	classLabel,
}: {
	frame: number;
	time: number;
	track: YoloTrackResultInput;
	classLabel: string;
}): TrackingMethodResult {
	return {
		frame,
		time,
		points: [
			{
				x: (track.bbox[0] + track.bbox[2]) / 2,
				y: (track.bbox[1] + track.bbox[3]) / 2,
				status: 0,
				error: 0,
			},
		],
		bbox: track.bbox,
		classLabel,
		trackId: track.trackId,
	};
}
