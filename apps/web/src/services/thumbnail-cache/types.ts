import type { AssetThumbnailPlan } from "@rimecut/api";

/**
 * Source-level horizontal atlas, progressively filled by Worker-sized bitmaps.
 * The canvas is stable until source/Worker invalidation; subscribers are notified
 * before consumers redraw a replacement. Missing cells are static placeholders.
 * A null atlas is possible in headless runtimes without canvas support.
 */
export interface ThumbnailStrip {
	readonly atlas: HTMLCanvasElement | OffscreenCanvas | null;
	readonly plan: AssetThumbnailPlan;
	/** The stream has ended (possibly with missing cells after a failure). */
	readonly complete: boolean;
	/** How many cells currently hold a frame. */
	readonly sampledCount: number;
	/**
	 * `sampledMask[i] === true` iff cell `i` holds a frame. Length =
	 * `plan.frameCount`. Read-only — the array reference is stable, but
	 * its contents mutate; consumers MUST re-read on `subscribe` fire.
	 */
	readonly sampledMask: ReadonlyArray<boolean>;
}
