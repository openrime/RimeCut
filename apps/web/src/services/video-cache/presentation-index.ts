/** Identify decoded frames using the same presentation index as preview. */
export function presentationIndexForTimestamp(
	metas: readonly { tsUs: number }[],
	tsUs: number,
): number {
	let lo = 0;
	let hi = metas.length - 1;
	let best = -1;
	let bestDiff = Number.POSITIVE_INFINITY;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const diff = metas[mid].tsUs - tsUs;
		const absDiff = Math.abs(diff);
		if (absDiff < bestDiff) {
			bestDiff = absDiff;
			best = mid;
		}
		if (diff === 0) return mid;
		if (diff < 0) lo = mid + 1;
		else hi = mid - 1;
	}
	return best;
}

export interface PresentationFrameMeta {
	/** Original packet PTS in seconds; never reconstructed from media ticks. */
	timestamp: number;
	tsUs: number;
}

interface IndexedSample {
	readonly microsecondTimestamp: number;
	close(): void;
}

interface IndexedSampleSink<T extends IndexedSample> {
	samples(
		startTimestamp?: number,
		endTimestamp?: number,
	): AsyncGenerator<T, void, unknown>;
}

/**
 * Decode a bounded window from its preceding keyframe, then select frames by
 * presentation identity. Each yielded sample belongs to the caller; skipped
 * samples and the underlying iterator are released here, including on abort.
 */
export async function* samplesAtPresentationIndices<T extends IndexedSample>(
	sink: IndexedSampleSink<T>,
	metas: readonly PresentationFrameMeta[],
	indices: readonly number[],
	signal: AbortSignal,
): AsyncGenerator<T, void, unknown> {
	if (indices.length === 0) return;
	for (let i = 0; i < indices.length; i++) {
		const index = indices[i];
		if (
			!Number.isInteger(index) ||
			index < 0 ||
			index >= metas.length ||
			(i > 0 && index <= indices[i - 1])
		) {
			throw new Error("[source-index] Invalid presentation sample indices");
		}
	}
	signal.throwIfAborted();
	const first = metas[indices[0]];
	const end = metas[indices[indices.length - 1] + 1];
	let target = 0;
	let previous = -1;
	for await (const sample of sink.samples(first.timestamp, end?.timestamp)) {
		let transferred = false;
		try {
			signal.throwIfAborted();
			const index = presentationIndexForTimestamp(
				metas,
				sample.microsecondTimestamp,
			);
			if (index < 0 || index <= previous) {
				throw new Error("[decode] Invalid or out-of-order presentation frame");
			}
			previous = index;
			if (index < indices[target]) continue;
			if (index !== indices[target]) {
				throw new Error(
					`[decode] Missing presentation index ${indices[target]}; decoded ${index}`,
				);
			}
			transferred = true;
			target++;
			yield sample;
			if (target === indices.length) return;
		} finally {
			if (!transferred) sample.close();
		}
	}
	throw new Error(`[decode] Missing presentation index ${indices[target]}`);
}
