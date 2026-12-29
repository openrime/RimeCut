import {
	removeTrackingHistory,
	snapshotTrackingHistory,
} from "@/lib/tracking/tracking-history";
import { useTrackingStore } from "@/lib/tracking/tracking-store";
import { trackingUvToRawUv } from "@rimecut/provider-panorama-direct";
import type { TrackingFrameResult } from "@rimecut/tracking-contract";
import type { TrackingHistoryEntry } from "@/lib/tracking/tracking-history";
import type { DirectTrackingPose } from "@rimecut/provider-panorama-direct";
import type { ElementAnimations, ScalarChannel } from "@/lib/animation/types";
import type { VideoElement } from "@/lib/timeline";
import { readPanoramaFromParams } from "@rimecut/plugin-panorama/runtime";
import {
	resolveMovementParam,
	resolveMovementDiscreteParam,
} from "@/lib/movement/evaluator";
import {
	enclosingTrackingBounds,
	trackingPointToPanoramaAngles,
	type PanoramaTrackingSourceModel,
	unwrapPanoramaPan,
} from "@/lib/tracking/panorama-tracking-projection";

function trackingBboxArea(
	bbox: readonly [number, number, number, number],
	pose: DirectTrackingPose | null,
	panoramic: boolean,
): number {
	if (!panoramic) {
		return Math.max(1e-6, (bbox[2] - bbox[0]) * (bbox[3] - bbox[1]));
	}
	const corners = [
		{ x: bbox[0], y: bbox[1] },
		{ x: bbox[2], y: bbox[1] },
		{ x: bbox[2], y: bbox[3] },
		{ x: bbox[0], y: bbox[3] },
	].map((point) => (pose ? trackingUvToRawUv(point, pose) : point));
	const rawBounds = enclosingTrackingBounds(corners);
	return Math.max(1e-6, (rawBounds?.width ?? 0) * (rawBounds?.height ?? 0));
}

/**
 * Bake pending tracking results into element keyframes.
 *
 * The tracking preview loop (see `tracking-handles.tsx`) accumulates one
 * `TrackingFrameResult` per marker/region every time playback advances past a
 * new frame. Normal-video position remains on `tracking.result.{x,y}`.
 * Panorama position is a clean cutover to `panorama.{pan,tilt}` after the
 * per-frame stabilization pose is undone; longitude is unwrapped before
 * linear interpolation so a seam crossing never produces a 360° spin.
 *
 * `applyMode` selects which channels to write:
 * - `position`  → x, y
 * - `scale`     → scale
 * - `rotation`  → rotation (only meaningful for multi-point tracks; skipped
 *                 with a note for single-point / bbox-only tracks)
 * - `all`       → all four
 *
 * Frames with `points[0].status !== 0` (lost / diverged) are dropped —
 * baking placeholder zeros would create visible discontinuities.
 *
 * - Panorama bboxes re-index all four corners through the frame pose, then
 *   measure a seam-aware raw-ERP AABB before computing the area ratio.
 * - Normal-video bboxes retain their existing canvas-space area ratio.
 *
 * Returns the count of keyframes written and any human-readable reasons for
 * things we intentionally skipped (e.g. no data yet, rotation unsupported).
 * Currently `interpolation` is always `"linear"` — good enough for tracking
 * that samples every frame.
 */
export function bakeTrackingToKeyframes(args: {
	editor: {
		timeline: {
			upsertKeyframes(a: {
				keyframes: Array<{
					trackId: string;
					elementId: string;
					propertyPath: string;
					time: number;
					value: number;
					interpolation?: string;
				}>;
			}): void;
		};
	};
	trackId: string;
	elementId: string;
	applyMode: "position" | "scale" | "rotation" | "all";
	/** Playback ticks per second — usually 120_000 (see editor.playback). */
	ticksPerSecond: number;
	/** All accumulated results across every marker/region on this element. */
	resultsByMarker: Record<string, TrackingHistoryEntry[]>;
	/** IDs of markers/regions belonging to this element (filters the store). */
	markerIds: readonly string[];
	/** Present only for panorama elements. Position bake then owns pan/tilt. */
	panoramaSourceModel?: PanoramaTrackingSourceModel;
	panoramaElement?: Pick<VideoElement, "params" | "animations" | "movements">;
}): { keyframesWritten: number; skipped: string[] } {
	const skipped: string[] = [];

	const wantsPosition =
		args.applyMode === "position" || args.applyMode === "all";
	const wantsScale = args.applyMode === "scale" || args.applyMode === "all";
	const wantsRotation =
		args.applyMode === "rotation" || args.applyMode === "all";

	// Rotation is only computable from multi-point tracks (LK with 3+ points).
	// Today's tracking runs one marker per target, so rotation is always skipped.
	// Kept behind an explicit note so a future affine tracker can flip this on.
	if (wantsRotation) {
		skipped.push(
			"rotation channel not supported yet — need multi-point tracker",
		);
	}

	// Merge every marker's history — most elements only have one marker in
	// practice, but the API supports many. When two markers have data for the
	// same frame we prefer the one with lower id (deterministic).
	// The merged entry keeps the marker's own frame pose so bake can re-index
	// tracking coordinates into the raw (unstabilized) world when a panorama
	// stabilization quaternion was active.
	const merged = new Map<
		number,
		{ result: TrackingFrameResult; pose: DirectTrackingPose | null }
	>();
	for (const id of [...args.markerIds].sort()) {
		const arr = args.resultsByMarker[id];
		if (!arr) continue;
		for (const entry of arr) {
			const r = entry.result;
			if (r.points.length === 0 || r.points[0].status !== 0) continue;
			if (!merged.has(r.frame))
				merged.set(r.frame, { result: r, pose: entry.pose });
		}
	}
	if (merged.size === 0) {
		skipped.push("no tracked frames — play back with tracking enabled first");
		return { keyframesWritten: 0, skipped };
	}

	// Establish scale baseline from the earliest successfully-tracked frame
	// that has a bbox. Without a bbox baseline we can't produce a ratio.
	let baselineArea: number | null = null;
	if (wantsScale) {
		const frames = [...merged.keys()].sort((a, b) => a - b);
		for (const f of frames) {
			const r = merged.get(f);
			if (!r || !r.result.bbox) continue;
			const area = trackingBboxArea(
				r.result.bbox,
				r.pose,
				args.panoramaSourceModel !== undefined,
			);
			baselineArea = area;
			break;
		}
		if (baselineArea === null) {
			skipped.push("scale channel skipped — tracker did not produce bboxes");
		}
	}

	const keyframes: Array<{
		trackId: string;
		elementId: string;
		propertyPath: string;
		time: number;
		value: number;
		interpolation: string;
	}> = [];

	let previousPan: number | null = null;
	const orderedFrames = [...merged.entries()].sort(([a], [b]) => a - b);
	for (const [, { result: r, pose }] of orderedFrames) {
		// r.time is the authoritative media time in seconds.
		const timeTicks = Math.round(r.time * args.ticksPerSecond);

		if (wantsPosition && r.points.length > 0) {
			// Re-index the stabilized tracking-ERP point into the raw
			// (unstabilized) world so baked motion stays camera-anchored.
			const p = pose ? trackingUvToRawUv(r.points[0], pose) : r.points[0];
			if (args.panoramaSourceModel) {
				const element = args.panoramaElement;
				const desc =
					element &&
					readPanoramaFromParams({
						params: element.params,
						isPanoramic: true,
						allowOutOfDomainSphere: true,
					});
				const mode =
					desc &&
					resolveMovementDiscreteParam({
						movements: element?.movements,
						propertyPath: "panorama.mode",
						localTime: timeTicks,
						fallbackValue: desc.mode,
					});
				const distance =
					desc &&
					resolveMovementParam({
						movements: element?.movements,
						animations: element?.animations,
						propertyPath: "panorama.avmDistance",
						localTime: timeTicks,
						fallbackValue: desc.avmDistance,
					});
				const angles = trackingPointToPanoramaAngles(p, {
					mode: mode === "avm" ? "avm" : "erp",
					avmDistance: distance ?? 4,
					sourceModel: args.panoramaSourceModel,
				});
				if (!angles) {
					skipped.push("AVM tracking point has no visible bowl intersection");
					continue;
				}
				const pan: number =
					previousPan === null
						? angles.pan
						: unwrapPanoramaPan(angles.pan, previousPan);
				previousPan = pan;
				keyframes.push({
					trackId: args.trackId,
					elementId: args.elementId,
					propertyPath: "panorama.pan",
					time: timeTicks,
					value: pan,
					interpolation: "linear",
				});
				keyframes.push({
					trackId: args.trackId,
					elementId: args.elementId,
					propertyPath: "panorama.tilt",
					time: timeTicks,
					value: angles.tilt,
					interpolation: "linear",
				});
			} else {
				keyframes.push({
					trackId: args.trackId,
					elementId: args.elementId,
					propertyPath: "tracking.result.x",
					time: timeTicks,
					value: p.x,
					interpolation: "linear",
				});
				keyframes.push({
					trackId: args.trackId,
					elementId: args.elementId,
					propertyPath: "tracking.result.y",
					time: timeTicks,
					value: p.y,
					interpolation: "linear",
				});
			}
		}

		if (wantsScale && baselineArea !== null && r.bbox) {
			const area = trackingBboxArea(
				r.bbox,
				pose,
				args.panoramaSourceModel !== undefined,
			);
			const scale = Math.sqrt(area / baselineArea);
			keyframes.push({
				trackId: args.trackId,
				elementId: args.elementId,
				propertyPath: "tracking.result.scale",
				time: timeTicks,
				value: scale,
				interpolation: "linear",
			});
		}
	}

	if (keyframes.length === 0) {
		return { keyframesWritten: 0, skipped };
	}

	args.editor.timeline.upsertKeyframes({ keyframes });
	return { keyframesWritten: keyframes.length, skipped };
}

/** Convenience entry point wired into `PluginHostProvider`. */
export function bakeTrackingFromHostContext(args: {
	editor: {
		timeline: {
			upsertKeyframes(a: {
				keyframes: Array<{
					trackId: string;
					elementId: string;
					propertyPath: string;
					time: number;
					value: number;
					interpolation?: string;
				}>;
			}): void;
		};
	};
	trackId: string;
	elementId: string;
	applyMode: "position" | "scale" | "rotation" | "all";
	/** Marker/region IDs belonging to this element — plugin passes them from
	 *  its own params (they live in `tracking.markersList` / `tracking.regionsList`). */
	markerIds: readonly string[];
	panoramaSourceModel?: PanoramaTrackingSourceModel;
	panoramaElement?: Pick<VideoElement, "params" | "animations" | "movements">;
}): { keyframesWritten: number; skipped: string[] } {
	return bakeTrackingToKeyframes({
		editor: args.editor,
		trackId: args.trackId,
		elementId: args.elementId,
		applyMode: args.applyMode,
		ticksPerSecond: 120_000,
		resultsByMarker: snapshotTrackingHistory(args.elementId, args.markerIds),
		markerIds: args.markerIds,
		panoramaSourceModel: args.panoramaSourceModel,
		panoramaElement: args.panoramaElement,
	});
}

/**
 * Wipe all tracking artifacts for an element.
 *
 * Removes panorama position channels plus the legacy `tracking.result.*`
 * channels, then clears reactive results and non-reactive bake history for
 * every marker. Keeping both channel families here is intentional migration
 * cleanup; new panorama position bakes no longer write the legacy x/y paths.
 * Marker/region definitions remain plugin-owned and are cleared through the
 * plugin's normal element-parameter update.
 */
export function clearTrackingFromHostContext(args: {
	editor: {
		timeline: {
			removeKeyframes(a: {
				keyframes: Array<{
					trackId: string;
					elementId: string;
					propertyPath: string;
					keyframeId: string;
				}>;
			}): void;
		};
	};
	trackId: string;
	elementId: string;
	/** Element animations from the current scene — host reads this to enumerate
	 *  existing keyframe IDs to remove. `undefined` when the element has no
	 *  animations at all (nothing to remove). */
	animations: ElementAnimations | undefined;
	/** Marker/region IDs to wipe from the tracking-store. Host reads them from
	 *  the same element params the plugin already owns. */
	markerIds: readonly string[];
	/** Async hosts defer runtime retirement until canonical writes succeed. */
	retainRuntimeHistory?: boolean;
}): { keyframesRemoved: number } {
	// Panorama position bake owns pan/tilt; legacy result channels remain in
	// the list so Clear removes artifacts created before the clean cutover.
	const channels = [
		"panorama.pan",
		"panorama.tilt",
		"tracking.result.x",
		"tracking.result.y",
		"tracking.result.scale",
		"tracking.result.rotation",
	] as const;
	const toRemove: Array<{
		trackId: string;
		elementId: string;
		propertyPath: string;
		keyframeId: string;
	}> = [];
	if (args.animations) {
		for (const path of channels) {
			const channel = args.animations[path];
			// Every owned path is scalar; composite vec2/color channels never land here.
			const scalar = channel as ScalarChannel | undefined;
			if (!scalar || !scalar.keys) continue;
			for (const key of scalar.keys) {
				toRemove.push({
					trackId: args.trackId,
					elementId: args.elementId,
					propertyPath: path,
					keyframeId: key.id,
				});
			}
		}
	}
	if (toRemove.length > 0) {
		args.editor.timeline.removeKeyframes({ keyframes: toRemove });
	}

	// 2. Drop runtime tracking history for each marker/region on this
	//    element. Overlays subscribe to the latest-result store — clearing
	//    makes cross-hairs and bboxes disappear immediately — while bake
	//    history lives in the non-reactive accumulator.
	if (!args.retainRuntimeHistory)
		releaseTrackingHistory(args.elementId, args.markerIds);

	return { keyframesRemoved: toRemove.length };
}

export function releaseTrackingHistory(
	elementId: string,
	markerIds: readonly string[],
): void {
	const store = useTrackingStore.getState();
	for (const id of markerIds) {
		store.removeResults(elementId, id);
		removeTrackingHistory(elementId, id);
	}
}
