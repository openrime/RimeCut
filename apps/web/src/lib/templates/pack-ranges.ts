import type { TScene, TimelineElement } from "@/lib/timeline/types";
import { getSourceTimeAtClipTime } from "@/lib/retime";
import { TICKS_PER_SECOND } from "@/lib/wasm";
/**
 * Time-range packaging for template export.
 *
 * A saved template is a self-contained, apply-oriented artifact: it does not
 * need to support re-editing beyond the trimmed ranges actually placed on
 * the timeline (unlike a project save, which preserves the whole source).
 * Splitting an 8 GB source and using 30 s must package ~30 s of encoded
 * media, not the raw file.
 *
 * This module computes, per mediaId, the union of timeline-used source
 * ranges using each element's retime source mapping, then remaps source
 * coordinates onto the encoded asset's compacted timeline.
 */

export interface SourceRange {
	/** Inclusive start, MediaTime ticks. */
	start: number;
	/** Exclusive end, MediaTime ticks. */
	end: number;
}

/** Ranges with gaps below this are merged into one encoded span, avoiding a
 * flurry of near clips turning into many tiny re-seeks. */
export const RANGE_MERGE_GAP_TICKS = TICKS_PER_SECOND;

/** Union of timeline-used source ranges per mediaId, in encounter order. */
export function collectUsedRanges(scene: TScene): Map<string, SourceRange[]> {
	const ranges = new Map<string, SourceRange[]>();

	const scanTracks = (tracks: Iterable<{ elements: TimelineElement[] }>) => {
		for (const track of tracks) {
			for (const element of track.elements) scanElement(element);
		}
	};

	const pushRange = (mediaId: string, element: TimelineElement) => {
		const trimStart = Number(element.trimStart ?? 0);
		const duration = Number(element.duration ?? 0);
		if (duration <= 0) return;
		const sourceSpan = getSourceTimeAtClipTime({
			clipTime: duration,
			retime: "retime" in element ? element.retime : undefined,
			sourceStart: trimStart,
		});
		const list = ranges.get(mediaId) ?? [];
		list.push({ start: trimStart, end: trimStart + sourceSpan });
		ranges.set(mediaId, list);
	};

	const scanElement = (element: TimelineElement) => {
		if (element.type === "template-clip") {
			scanTracks([
				element.templateScene.tracks.main,
				...element.templateScene.tracks.overlay,
				...element.templateScene.tracks.audio,
			]);
			return;
		}
		if (element.type === "video") {
			pushRange(element.mediaId, element);
			return;
		}
		if (element.type === "image") {
			const trimStart = Number(element.trimStart ?? 0);
			const duration = Number(element.duration ?? 0);
			if (duration <= 0) return;
			const list = ranges.get(element.mediaId) ?? [];
			list.push({ start: trimStart, end: trimStart + duration });
			ranges.set(element.mediaId, list);
			return;
		}
		if (element.type === "audio" && element.sourceType === "upload")
			pushRange(element.mediaId, element);
	};

	scanTracks([
		scene.tracks.main,
		...scene.tracks.overlay,
		...scene.tracks.audio,
	]);

	const merged = new Map<string, SourceRange[]>();
	for (const [mediaId, list] of ranges) {
		merged.set(mediaId, mergeRanges(list));
	}
	return merged;
}

/** Sorts, merges overlapping/adjacent ranges and those separated by less
 * than `gap`; returned sorted and disjoint. */
export function mergeRanges(
	ranges: SourceRange[],
	gap = RANGE_MERGE_GAP_TICKS,
): SourceRange[] {
	if (ranges.length === 0) return [];
	const sorted = [...ranges].sort((a, b) => a.start - b.start);
	const merged: SourceRange[] = [{ ...sorted[0] }];
	for (const range of sorted.slice(1)) {
		const last = merged[merged.length - 1];
		if (range.start <= last.end + gap) {
			last.end = Math.max(last.end, range.end);
		} else {
			merged.push({ ...range });
		}
	}
	return merged;
}

/**
 * Remaps trim/starts of a scene copy onto encoded assets whose timeline is
 * the concatenation of the packed ranges. Elements keep their timeline
 * `startTime` (content placement is unchanged) — only source-relative
 * fields move.
 */
export function remapSceneForPackedRanges({
	scene,
	packMap,
}: {
	scene: TScene;
	/** mediaId → packed ranges; must be sorted/disjoint (mergeRanges output). */
	packMap: Map<string, SourceRange[]>;
}): TScene {
	const remapped = structuredClone(scene);
	const scanTracks = (tracks: Iterable<{ elements: TimelineElement[] }>) => {
		for (const track of tracks) {
			for (const element of track.elements) scanElement(element);
		}
	};
	const scanElement = (element: TimelineElement) => {
		if (element.type === "template-clip") {
			scanTracks([
				element.templateScene.tracks.main,
				...element.templateScene.tracks.overlay,
				...element.templateScene.tracks.audio,
			]);
			return;
		}
		if (element.type === "image") return; // bytes are embedded as-is
		const isPackedMedia =
			element.type === "video" ||
			(element.type === "audio" && element.sourceType === "upload");
		if (!isPackedMedia) return;
		const ranges = packMap.get(element.mediaId);
		if (!ranges) return;

		const duration = Number(element.duration ?? 0);
		const trimStart = Number(element.trimStart ?? 0);
		const oldSourceEnd =
			trimStart +
			getSourceTimeAtClipTime({
				clipTime: duration,
				retime: "retime" in element ? element.retime : undefined,
				sourceStart: trimStart,
			});
		const newTrimStart = mapTime(trimStart, ranges);
		const newSourceEnd = mapTime(oldSourceEnd, ranges);
		const packedDuration = ranges.reduce(
			(total, range) => total + range.end - range.start,
			0,
		);
		element.trimStart = newTrimStart as TimelineElement["trimStart"];
		element.sourceDuration =
			packedDuration as TimelineElement["sourceDuration"];
		element.trimEnd = Math.max(
			0,
			packedDuration - newSourceEnd,
		) as TimelineElement["trimEnd"];
		if (element.retime?.mode === "curve") {
			const delta = newTrimStart - trimStart;
			element.retime = {
				...element.retime,
				points: element.retime.points.map((point) => ({
					...point,
					sourceTime: (Number(point.sourceTime) +
						delta) as typeof point.sourceTime,
				})),
			};
		}
	};
	scanTracks([
		remapped.tracks.main,
		...remapped.tracks.overlay,
		...remapped.tracks.audio,
	]);
	return remapped;
}

/** Maps an absolute source time into the packed timeline; times outside all
 * ranges clamp to the nearest boundary. */
export function mapTime(time: number, ranges: SourceRange[]): number {
	let offset = 0;
	for (const range of ranges) {
		if (time < range.start) return offset; // before this range: clamp back
		if (time <= range.end) return offset + (time - range.start);
		offset += range.end - range.start;
	}
	return offset;
}
