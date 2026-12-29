import type { ClipStatusRange } from "@rimecut/api";
export function layoutClipStatus(
	ranges: readonly ClipStatusRange[],
	duration: number,
	toClip: (source: number) => number,
) {
	if (!(duration > 0)) return [];
	const percent = (t: number) =>
		Math.min(100, Math.max(0, (100 * toClip(t)) / duration));
	return ranges.flatMap(({ start, end, state }) => {
		if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start)
			return [];
		const left = percent(start),
			right = percent(end);
		return right > left ? [{ left, width: right - left, state }] : [];
	});
}
