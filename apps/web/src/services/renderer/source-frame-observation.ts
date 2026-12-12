/**
 * Source-frame observations: which decoded video sample actually reached the
 * presented frame, and at which element-local animation time.
 *
 * Rust owns frame evaluation, so this module never evaluates a scene or reads
 * a `FrameDescriptor` layer graph. Observations are derived from the Rust
 * scene-frame metadata (occurrence → element + local time) joined with the
 * host's decoded samples (the exact pixels handed to the compositor).
 */

export interface PresentedSourceFrame {
	previewSessionId?: string;
	surfaceId?: string;
	frameIndex?: number;
	/** Rust scene-frame qualified occurrence id; matches provider instanceKey. */
	instanceKey?: string;
	elementId: string;
	sourcePtsUs: number;
	elementLocalTime: number;
}

const TICKS_PER_SECOND = 120_000;

/** The Rust metadata fields one observation needs. */
export interface SourceFrameObservationEntry {
	readonly occurrenceId: string;
	readonly elementId: string;
	readonly localTime?: number;
	readonly sourceTime?: number;
}

/** A decoded sample description; `timestamp` is presentation time in seconds. */
export interface SourceFrameObservationSample {
	readonly timestamp: number;
}

/**
 * Join Rust-resolved occurrences with the samples that were actually decoded.
 * An occurrence without a sample rendered no source pixels this frame, so it
 * is not an observation.
 */
export function frameSourceObservations(
	entries: readonly SourceFrameObservationEntry[],
	samples: ReadonlyMap<string, SourceFrameObservationSample>,
): PresentedSourceFrame[] {
	const frames: PresentedSourceFrame[] = [];
	for (const entry of entries) {
		const sample = samples.get(entry.occurrenceId);
		if (!sample) continue;
		const decoded = Number.isFinite(sample.timestamp)
			? sample.timestamp * 1_000_000
			: undefined;
		const fallback =
			entry.sourceTime !== undefined && Number.isFinite(entry.sourceTime)
				? (entry.sourceTime / TICKS_PER_SECOND) * 1_000_000
				: undefined;
		const sourcePtsUs = decoded ?? fallback;
		if (sourcePtsUs === undefined) continue;
		frames.push({
			instanceKey: entry.occurrenceId,
			elementId: entry.elementId,
			sourcePtsUs: Math.round(sourcePtsUs),
			elementLocalTime: entry.localTime ?? 0,
		});
	}
	return frames;
}

/**
 * Observations belong to one prepared frame's lifetime. A WeakMap keeps the
 * render inputs untouched while letting presentation paths read what the host
 * decoded for this exact frame.
 */
const preparedFrameObservations = new WeakMap<
	object,
	readonly PresentedSourceFrame[]
>();

export function attachSourceFrames(
	prepared: object,
	frames: readonly PresentedSourceFrame[],
): void {
	preparedFrameObservations.set(prepared, frames);
}

export function preparedSourceFrames(
	prepared: object,
): readonly PresentedSourceFrame[] {
	return preparedFrameObservations.get(prepared) ?? [];
}
