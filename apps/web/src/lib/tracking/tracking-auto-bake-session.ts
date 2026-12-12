import type { PanoramaTrackingSourceModel } from "./panorama-tracking-projection";
import type { VideoElement } from "@/lib/timeline";

export type TrackingBakeApplyMode = "position" | "scale" | "rotation" | "all";

export interface TrackingBakeTarget {
	readonly trackId: string;
	readonly elementId: string;
	readonly applyMode: TrackingBakeApplyMode;
	readonly markerIds?: readonly string[];
	readonly panoramaSourceModel?: PanoramaTrackingSourceModel;
	readonly panoramaElement?: Pick<
		VideoElement,
		"params" | "animations" | "movements"
	>;
}

export interface TrackingAutoBakeUpdate {
	readonly isPlaying: boolean;
	readonly target: TrackingBakeTarget | null;
}

/**
 * Tracks one playback-owned Bake session. A session is consumed exactly once
 * when playback stops or its target changes; React effect cleanup is not part
 * of this state machine and therefore cannot duplicate a Bake.
 */
export class TrackingAutoBakeSession {
	private active: TrackingBakeTarget | null = null;
	private playing = false;

	update(update: TrackingAutoBakeUpdate): TrackingBakeTarget | null {
		const targetChanged = !sameIdentity(this.active, update.target);
		const finalized =
			this.playing &&
			this.active !== null &&
			(!update.isPlaying || targetChanged)
				? this.active
				: null;

		if (update.isPlaying && update.target !== null) {
			this.active = update.target;
		} else if (!update.isPlaying || update.target === null) {
			this.active = null;
		}
		this.playing = update.isPlaying;
		return finalized;
	}

	finish(): TrackingBakeTarget | null {
		const finalized = this.playing ? this.active : null;
		this.active = null;
		this.playing = false;
		return finalized;
	}
}

function sameIdentity(
	left: TrackingBakeTarget | null,
	right: TrackingBakeTarget | null,
): boolean {
	return (
		left?.trackId === right?.trackId && left?.elementId === right?.elementId
	);
}
