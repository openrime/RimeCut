import { useEffect, useRef, useState } from "react";
import { usePluginHost } from "@rimecut/api";
import type { PropertyTabContext } from "@rimecut/api/react";
import {
	sampleAtLocalTime,
	type ProjectedTrack,
	type TrackSample,
} from "../track-projection";

/**
 * Maps the current playhead through the host's canonical retime map, then
 * queries GNSS sample timestamps in source time.
 *
 * Subscribes to `playback.onUpdate` (rAF cadence while playing) and
 * `playback.onSeek` (immediate on scrub). Recomputes only the current
 * sample — MapLibre layers are not touched by this hook; the calling
 * component is expected to feed the returned sample into a marker.
 *
 * The hook returns state (not a ref) because MapLibre marker updates
 * happen in `useEffect` on the calling side; making it stateful lets
 * React's reconciliation batch UI paints. If profiling ever shows this
 * as a bottleneck at 60 fps + 16 k points, swap to a ref + imperative
 * marker update.
 */
export function useCurrentPosition(
	track: ProjectedTrack | null,
	ctx: PropertyTabContext,
): TrackSample | null {
	const host = usePluginHost();
	const [sample, setSample] = useState<TrackSample | null>(null);

	const trackRef = useRef(track);
	trackRef.current = track;

	const sourceTimeAtTimeline = ctx.sourceTimeAtTimeline;

	useEffect(() => {
		if (!track) {
			setSample(null);
			return;
		}

		const compute = (timelineTime: number) => {
			const t = trackRef.current;
			if (!t) return;
			setSample(sampleAtLocalTime(t, sourceTimeAtTimeline(timelineTime)));
		};

		compute(host.editor.playback.getCurrentTime());

		const off1 = host.editor.playback.onUpdate(compute);
		const off2 = host.editor.playback.onSeek(compute);
		return () => {
			off1();
			off2();
		};
	}, [track, sourceTimeAtTimeline, host.editor.playback]);

	return sample;
}
