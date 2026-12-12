import type { TimelineTrack, VideoElement } from "@/lib/timeline/types";
import type { MediaAsset } from "@/lib/media/types";
import { findExplicitAnchorVideo } from "@/lib/gauge/anchor-resolution";
import { isEligiblePanoramaVideo } from "@/lib/movement/eligibility";
import { resolveMovementDiscreteParam } from "@/lib/movement/evaluator";

export type GlobeAvailabilityStatus =
	| "ready"
	| "missing"
	| "out_of_range"
	| "erp"
	| "not_panoramic";

export interface GlobeAvailabilityCheck {
	status: GlobeAvailabilityStatus;
	anchor?: VideoElement;
	mode?: string;
	reason?: GlobeAvailabilityStatus;
}

/**
 * Checks whether a globe gauge has an active, valid panorama video anchor at playhead time T.
 *
 * Rules:
 * 1. Must have explicit sourceElementId (no silent fallback to covering video).
 * 2. Anchor video must exist on a video track.
 * 3. Anchor video must be valid at T: startTime <= T < startTime + duration.
 * 4. Anchor video must be panoramic (metadata or panorama params).
 * 5. Evaluated panorama.mode at T must NOT be "erp" (if erp, globe is hidden).
 */
export function checkGlobeAnchorAvailability({
	tracks,
	sourceElementId,
	time,
	mediaMap,
}: {
	tracks: readonly TimelineTrack[];
	sourceElementId?: string;
	time: number;
	mediaMap?: ReadonlyMap<string, MediaAsset> | Map<string, MediaAsset>;
}): GlobeAvailabilityCheck {
	if (!sourceElementId) {
		return { status: "missing", reason: "missing" };
	}

	const anchor = findExplicitAnchorVideo({ tracks, sourceElementId });
	if (!anchor) {
		return { status: "missing", reason: "missing" };
	}

	const start = Number(anchor.startTime);
	const end = start + Number(anchor.duration);
	if (!Number.isFinite(time) || time < start || time >= end) {
		return { status: "out_of_range", anchor, reason: "out_of_range" };
	}

	const mediaAsset = mediaMap?.get(anchor.mediaId);
	const eligible = isEligiblePanoramaVideo({
		element: anchor,
		mediaAsset: mediaAsset ?? null,
	});
	if (!eligible) {
		return { status: "not_panoramic", anchor, reason: "not_panoramic" };
	}

	const localTime = time - start;
	const mode = resolveMovementDiscreteParam({
		movements: anchor.movements,
		propertyPath: "panorama.mode",
		localTime,
		fallbackValue:
			(anchor.params?.["panorama.mode"] as string | boolean | number) ??
			"little-planet",
	});

	if (mode === "erp") {
		return { status: "erp", anchor, mode: "erp", reason: "erp" };
	}

	return {
		status: "ready",
		anchor,
		mode: typeof mode === "string" ? mode : undefined,
	};
}

export function isGlobeAvailable(check: GlobeAvailabilityCheck): boolean {
	return check.status === "ready";
}

export function getGlobeHiddenReason(
	check: GlobeAvailabilityCheck,
): GlobeAvailabilityStatus | undefined {
	return check.status === "ready" ? undefined : check.status;
}
