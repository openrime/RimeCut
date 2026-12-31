import type { ClipStatusRange } from "@rimecut/api";
// Merge ranges per job, then use the most restrictive state across jobs.
// Missing ticks are pending. Failed and retained ticks cannot clear by waiting.
export function preparationTicks(
	jobs: readonly (readonly ClipStatusRange[])[],
	duration: number,
	toClip: (source: number) => number,
) {
	const totals = { pending: 0, unsupported: 0, failed: 0 };
	const events: [number, number, ClipStatusRange["state"], number][] = [];
	for (const [i, ranges] of jobs.entries()) {
		for (const { start, end, state } of ranges) {
			if (!Number.isFinite(start + end) || end <= start) continue;
			const a = Math.max(0, Math.round(toClip(start)));
			const b = Math.min(duration, Math.round(toClip(end)));
			if (!Number.isFinite(a + b) || b <= a) continue;
			events.push([a, i, state, 1], [b, i, state, -1]);
		}
	}
	const ready = jobs.map(() => 0);
	let cursor = 0,
		complete = 0,
		failed = 0,
		retained = 0;
	function step(t: number) {
		const dt = t - cursor;
		if (failed) totals.failed += dt;
		else if (retained) totals.unsupported += dt;
		else if (complete !== jobs.length) totals.pending += dt;
		cursor = t;
	}
	for (const [t, i, state, change] of events.sort((a, b) => a[0] - b[0])) {
		step(t);
		if (state === "failed") failed += change;
		if (state === "unsupported") retained += change;
		if (state === "ready") {
			if (ready[i] === 0) complete++;
			ready[i] += change;
			if (ready[i] === 0) complete--;
		}
	}
	step(duration);
	return totals;
}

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
