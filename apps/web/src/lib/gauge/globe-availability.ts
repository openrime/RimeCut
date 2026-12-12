import { findExplicitAnchorVideo } from "./anchor-resolution";
import type { TimelineTrack, VideoElement } from "@/lib/timeline/types";
import { resolvePanoramicMetadata } from "@rimecut/plugin-panorama/runtime";
import { resolveMovementDiscreteParam } from "@/lib/movement/evaluator";

export type GlobeAvailabilityStatus =
	| "ready"
	| "missing"
	| "out_of_range"
	| "erp"
	| "not_panoramic";

export function isGlobeAvailable(
	input: GlobeAvailabilityStatus | { status: GlobeAvailabilityStatus },
): boolean {
	return typeof input === "string"
		? input === "ready"
		: input.status === "ready";
}

export function isPanoramaVideo(
	element:
		| VideoElement
		| { type: string; params?: Record<string, unknown>; mediaId?: string },
	asset?: unknown,
): boolean {
	if (element.type !== "video") return false;
	if (
		typeof element.params?.["panorama.mode"] === "string" ||
		typeof element.params?.["panorama.stitchMode"] === "string"
	) {
		return true;
	}
	if (asset && typeof asset === "object") {
		const meta = resolvePanoramicMetadata(asset as Record<string, unknown>);
		if (meta !== undefined) return true;
	}
	return false;
}

export interface CheckGlobeAnchorAvailabilityArgs {
	tracks: readonly TimelineTrack[];
	sourceElementId?: string;
	time?: number;
	assets?: readonly unknown[];
}

export interface GlobeAnchorAvailabilityResult {
	status: GlobeAvailabilityStatus;
	anchor?: VideoElement;
	assetId?: string;
}

export function checkGlobeAnchorAvailability({
	tracks,
	sourceElementId,
	time,
	assets = [],
}: CheckGlobeAnchorAvailabilityArgs): GlobeAnchorAvailabilityResult {
	if (!sourceElementId) {
		return { status: "missing" };
	}

	const anchor = findExplicitAnchorVideo({ tracks, sourceElementId });
	if (!anchor) {
		return { status: "missing" };
	}

	let asset: unknown;
	if (anchor.mediaId) {
		for (const candidate of assets) {
			if (
				candidate &&
				typeof candidate === "object" &&
				"id" in candidate &&
				candidate.id === anchor.mediaId
			) {
				asset = candidate;
				break;
			}
		}
	}

	if (!isPanoramaVideo(anchor, asset)) {
		return { status: "not_panoramic", anchor, assetId: anchor.mediaId };
	}

	if (time !== undefined) {
		const start = Number(anchor.startTime);
		const end = start + Number(anchor.duration);
		if (time < start || time >= end) {
			return { status: "out_of_range", anchor, assetId: anchor.mediaId };
		}
	}

	const baseMode = anchor.params?.["panorama.mode"] as string | undefined;
	const mode =
		time !== undefined && anchor.movements
			? resolveMovementDiscreteParam({
					movements: anchor.movements,
					propertyPath: "panorama.mode",
					localTime: Math.max(0, time - Number(anchor.startTime)),
					fallbackValue: baseMode ?? "little-planet",
				})
			: baseMode;

	if (mode === "erp") {
		return { status: "erp", anchor, assetId: anchor.mediaId };
	}

	return { status: "ready", anchor, assetId: anchor.mediaId };
}
