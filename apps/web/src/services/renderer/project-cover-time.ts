import type {
	OverlayTrack,
	SceneTracks,
	TimelineElement,
	VideoTrack,
} from "@/lib/timeline/types";
import {
	roundMediaTime,
	TICKS_PER_SECOND,
	type FrameRate,
	type MediaTime,
} from "@/lib/wasm";

type VisualInterval = Readonly<{ start: number; end: number }>;
const VISUAL_TYPES = new Set<TimelineElement["type"]>([
	"video",
	"image",
	"text",
	"sticker",
	"graphic",
	"template-clip",
]);

/** Keep a useful visual frame when autosave happens while the playhead is in a timeline gap. */
export function chooseProjectCoverTime({
	tracks,
	currentTime,
	lastFrameTime,
	fps,
}: {
	tracks: SceneTracks;
	currentTime: MediaTime;
	lastFrameTime: MediaTime;
	fps: FrameRate;
}): MediaTime {
	const upperBound =
		Number.isFinite(lastFrameTime) && lastFrameTime >= 0 ? lastFrameTime : 0;
	const clampedCurrent = Number.isFinite(currentTime)
		? Math.min(Math.max(0, currentTime), upperBound)
		: 0;
	const intervals = collectVisualIntervals(tracks);
	if (intervals.length === 0) return roundMediaTime({ time: clampedCurrent });
	if (
		intervals.some(
			(interval) =>
				clampedCurrent >= interval.start && clampedCurrent < interval.end,
		)
	)
		return roundMediaTime({ time: clampedCurrent });
	const frameStep =
		Number.isFinite(fps.numerator) &&
		Number.isFinite(fps.denominator) &&
		fps.numerator > 0 &&
		fps.denominator > 0
			? Math.max(
					1,
					Math.round((TICKS_PER_SECOND * fps.denominator) / fps.numerator),
				)
			: Math.max(1, Math.round(TICKS_PER_SECOND / 30));
	let bestTime = clampedCurrent;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (const interval of intervals) {
		const inset = Math.min(frameStep, (interval.end - interval.start) / 2);
		const candidate =
			clampedCurrent < interval.start
				? interval.start + inset
				: interval.end - inset;
		const bounded = Math.min(Math.max(0, candidate), upperBound);
		const distance = Math.abs(bounded - clampedCurrent);
		if (distance < bestDistance) {
			bestDistance = distance;
			bestTime = bounded;
		}
	}
	return roundMediaTime({ time: bestTime });
}

function collectVisualIntervals(tracks: SceneTracks): VisualInterval[] {
	const intervals: VisualInterval[] = [];
	collectTrackIntervals(tracks.main, intervals);
	for (const track of tracks.overlay) collectTrackIntervals(track, intervals);
	return intervals.sort((left, right) => left.start - right.start);
}

function collectTrackIntervals(
	track: VideoTrack | OverlayTrack,
	intervals: VisualInterval[],
): void {
	if (track.hidden || track.type === "effect") return;
	for (const element of track.elements) {
		if (
			!VISUAL_TYPES.has(element.type) ||
			("hidden" in element && element.hidden === true)
		)
			continue;
		const start = Number(element.startTime);
		const duration = Number(element.duration);
		if (!Number.isFinite(start) || !Number.isFinite(duration) || duration <= 0)
			continue;
		intervals.push({ start: Math.max(0, start), end: start + duration });
	}
}
