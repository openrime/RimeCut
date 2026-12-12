/**
 * Per-instance stitch continuity, shared by the main-thread plugin and the
 * Worker render realm. A stitch-mode switch or a discontinuous source PTS
 * invalidates the provider's temporal state (and its named GPU resources), so
 * this tracker decides when a provider reset is due — it never touches GPU
 * state itself.
 */

/** A forward jump larger than this is a seek, not a dropped preview frame. */
export const SEEK_DISCONTINUITY_US = 1_500_000;

interface ContinuityEntry {
	readonly mode: string;
	readonly sourcePtsUs: number;
}

export interface ContinuityDecision {
	/** Mode whose provider state must be dropped before preparing this frame. */
	readonly resetMode: string | null;
}

/**
 * Continuity belongs to one surface's instance: the live preview and a cover or
 * export surface preparing the same occurrence must not reset or overwrite each
 * other's provider state.
 */
export function prepareStateKey(
	instanceKey: string,
	surfaceId: string | undefined,
): string {
	return `${surfaceId ?? ""}|${instanceKey}`;
}

export class PanoramaContinuity {
	private readonly states = new Map<string, ContinuityEntry>();

	/**
	 * Record the frame about to be prepared. Returns the mode whose provider
	 * state must be reset first (mode/provider switch or a seek), or `null`
	 * for a contiguous frame.
	 */
	begin({
		instanceKey,
		surfaceId,
		mode,
		sourcePtsUs,
	}: {
		instanceKey: string;
		surfaceId?: string;
		mode: string;
		sourcePtsUs: number;
	}): ContinuityDecision {
		const key = prepareStateKey(instanceKey, surfaceId);
		const previous = this.states.get(key);
		const seeked =
			previous !== undefined &&
			(sourcePtsUs < previous.sourcePtsUs ||
				sourcePtsUs - previous.sourcePtsUs > SEEK_DISCONTINUITY_US);
		this.states.set(key, { mode, sourcePtsUs });
		if (previous !== undefined && (previous.mode !== mode || seeked)) {
			return { resetMode: previous.mode };
		}
		return { resetMode: null };
	}

	/** Last mode prepared for a surface's instance (frame-presented feedback). */
	modeFor(
		instanceKey: string,
		surfaceId: string | undefined,
	): string | undefined {
		return this.states.get(prepareStateKey(instanceKey, surfaceId))?.mode;
	}

	/** Drop one surface's continuity (one-shot cover/thumbnail teardown). */
	clearSurface(surfaceId: string): void {
		const prefix = `${surfaceId}|`;
		for (const key of [...this.states.keys()]) {
			if (key.startsWith(prefix)) this.states.delete(key);
		}
	}

	clear(): void {
		this.states.clear();
	}
}
