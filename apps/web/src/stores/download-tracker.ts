import { create } from "zustand";

export interface DownloadEntry {
	/** Stable key. Same key → same download. Used for double-fire guarding. */
	readonly id: string;
	/** Short human label shown in the status bar (e.g. `"Freesound: Thunder crack"`). */
	readonly label: string;
	readonly startedAt: number;
}

interface DownloadTrackerState {
	downloads: readonly DownloadEntry[];
	/**
	 * Start tracking a download.
	 *
	 * Returns `true` if a NEW entry was added, `false` if `id` was already
	 * active — callers use this to reject duplicate concurrent starts
	 * (e.g. user spam-clicking the Sounds panel `+` button).
	 */
	beginDownload: (args: { id: string; label: string }) => boolean;
	finishDownload: (args: { id: string }) => void;
	isActive: (args: { id: string }) => boolean;
}

/**
 * Global tracker for in-flight background downloads shown in the status bar
 * left half. Not persisted — state resets on reload, which is what we want:
 * a stale "downloading…" chip after a hard refresh would lie.
 *
 * Currently populated by `insertFreesoundIntoTimeline`; the design is
 * agnostic to source, so future long-running fetches (model downloads,
 * template mirrors, …) can share the same UI real estate.
 */
export const useDownloadTracker = create<DownloadTrackerState>((set, get) => ({
	downloads: [],
	beginDownload: ({ id, label }) => {
		const { downloads } = get();
		if (downloads.some((d) => d.id === id)) return false;
		set({
			downloads: [
				...downloads,
				{ id, label, startedAt: Date.now() },
			],
		});
		return true;
	},
	finishDownload: ({ id }) => {
		set({ downloads: get().downloads.filter((d) => d.id !== id) });
	},
	isActive: ({ id }) => get().downloads.some((d) => d.id === id),
}));
