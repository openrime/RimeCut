import type { TimelineTrack } from "@/lib/timeline/types";

export interface OverlapInfo {
	name: string;
	startTime: number;
	duration: number;
	suggestedTime: number;
}

export function detectOverlap(
	track: TimelineTrack,
	excludeElementId: string,
	newStartTime: number,
	duration: number,
): OverlapInfo | null {
	const newEnd = newStartTime + duration;

	for (const el of track.elements) {
		if (el.id === excludeElementId) continue;
		const elEnd = el.startTime + el.duration;

		if (newStartTime < elEnd && newEnd > el.startTime) {
			const suggestedAfter = elEnd;
			const suggestedBefore = Math.max(0, el.startTime - duration);
			return {
				name: el.name,
				startTime: el.startTime,
				duration: el.duration,
				suggestedTime:
					Math.abs(newStartTime - suggestedAfter) <
					Math.abs(newStartTime - suggestedBefore)
						? suggestedAfter
						: suggestedBefore,
			};
		}
	}
	return null;
}
