import type { ImageElement, VideoElement } from "@/lib/timeline";
import { getSourceTimeAtClipTime } from "@/lib/retime";

/** Absolute timeline ticks -> absolute source ticks, including trim and retime. */
export function getPropertySourceTime(
	element: VideoElement | ImageElement,
	timelineTime: number,
): number {
	const clipTime = Math.max(
		0,
		Math.min(element.duration, timelineTime - element.startTime),
	);
	return (
		element.trimStart +
		getSourceTimeAtClipTime({
			clipTime,
			retime: element.type === "video" ? element.retime : undefined,
			sourceStart: element.trimStart,
		})
	);
}
