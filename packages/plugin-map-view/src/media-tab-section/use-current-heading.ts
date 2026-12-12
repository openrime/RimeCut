import { useEffect, useRef, useState } from "react";
import { usePluginHost } from "@rimecut/api";
import type { PropertyTabContext } from "@rimecut/api/react";
import { headingAtLocalTime, type ProjectedHeading } from "../heading-track";

/**
 * Subscribe to the playhead and return the interpolated yaw at the
 * current time, in radians. Returns `null` while heading data hasn't
 * loaded — callers should hide the arrow / render a fallback.
 *
 * Symmetric structure to `useCurrentPosition` on purpose: same
 * subscribe/unsubscribe pattern, same ref-vs-state trade-off, same
 * clamping semantics. Reviewers cross-reading the two hooks should see
 * one story, not two.
 */
export function useCurrentHeading(
	heading: ProjectedHeading | null,
	ctx: PropertyTabContext,
): number | null {
	const host = usePluginHost();
	const [yaw, setYaw] = useState<number | null>(null);

	const headingRef = useRef(heading);
	headingRef.current = heading;

	const sourceTimeAtTimeline = ctx.sourceTimeAtTimeline;

	useEffect(() => {
		if (!heading) {
			setYaw(null);
			return;
		}

		const compute = (timelineTime: number) => {
			const h = headingRef.current;
			if (!h) return;
			setYaw(headingAtLocalTime(h, sourceTimeAtTimeline(timelineTime)));
		};

		compute(host.editor.playback.getCurrentTime());

		const off1 = host.editor.playback.onUpdate(compute);
		const off2 = host.editor.playback.onSeek(compute);
		return () => {
			off1();
			off2();
		};
	}, [heading, sourceTimeAtTimeline, host.editor.playback]);

	return yaw;
}
