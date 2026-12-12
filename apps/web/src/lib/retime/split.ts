import type { RetimeConfig } from "@/lib/timeline";
import { getSourceTimeAtClipTime } from "./resolve";

export function getSourceSpanAtClipTime({
	clipTime,
	retime,
	sourceStart = 0,
	timeScale = 1,
}: {
	clipTime: number;
	retime?: RetimeConfig;
	sourceStart?: number;
	timeScale?: number;
}): number {
	return Math.max(
		0,
		getSourceTimeAtClipTime({ clipTime, retime, sourceStart, timeScale }),
	);
}

/**
 * Curves are anchored in absolute source time, so both split halves retain the
 * same complete curve. Their trim ranges determine which part is visible.
 */
export function splitRetimeAtClipTime({
	retime,
}: {
	retime?: RetimeConfig;
	splitClipTime: number;
	sourceStart?: number;
	timeScale?: number;
}): {
	left: RetimeConfig | undefined;
	right: RetimeConfig | undefined;
} {
	return { left: retime, right: retime };
}

export function adjustRetimeForTrimChange({
	retime,
}: {
	retime?: RetimeConfig;
	clipTrimTime: number;
	side: "start" | "end";
	sourceStart?: number;
	timeScale?: number;
}): RetimeConfig | undefined {
	return retime;
}
