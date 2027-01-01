import type { ExportJobStatus } from "@rimecut/api/headless";

/** Default rolling window width (5 seconds) for live export RTF statistics. */
export const DEFAULT_EXPORT_RTF_WINDOW_MS = 5_000;

interface ExportRtfSample {
	wallMs: number;
	mediaUs: number;
}

export interface ExportRtfSampleInput {
	completedMicroseconds: number;
	totalMicroseconds?: number;
	status?: ExportJobStatus;
	nowMs?: number;
}

export interface ExportRtfTrackerOptions {
	windowMs?: number;
	now?: () => number;
}

/**
 * Computes real-time export Real-Time Factor (RTF = wall elapsed / exported
 * output media duration) over a rolling wall-clock window.
 *
 * Values greater than 1 mean export is slower than real-time playback; values
 * below 1 mean faster than real time. Media duration uses the final timeline
 * output microseconds from the export controller, so speed/retime changes are
 * reflected automatically in the final exported duration.
 */
export class ExportRtfTracker {
	private readonly windowMs: number;
	private readonly now: () => number;
	private samples: ExportRtfSample[] = [];
	private head = 0;
	private hasStartedRunning = false;
	private lastRtf: number | null = null;

	constructor(options: ExportRtfTrackerOptions = {}) {
		const windowMs = options.windowMs ?? DEFAULT_EXPORT_RTF_WINDOW_MS;
		this.windowMs =
			Number.isFinite(windowMs) && windowMs > 0
				? windowMs
				: DEFAULT_EXPORT_RTF_WINDOW_MS;
		this.now = options.now ?? (() => performance.now());
	}

	getRtf(): number | null {
		return this.lastRtf;
	}

	reset(): void {
		this.samples = [];
		this.head = 0;
		this.hasStartedRunning = false;
		this.lastRtf = null;
	}

	record(input: ExportRtfSampleInput): number | null {
		if (input.status === "failed" || input.status === "cancelled") {
			return this.lastRtf;
		}
		if (
			!Number.isFinite(input.completedMicroseconds) ||
			input.completedMicroseconds < 0
		) {
			return this.lastRtf;
		}
		const wallMs = input.nowMs ?? this.now();
		if (!Number.isFinite(wallMs)) {
			return this.lastRtf;
		}
		const mediaUs =
			input.totalMicroseconds !== undefined &&
			Number.isFinite(input.totalMicroseconds) &&
			input.totalMicroseconds > 0
				? Math.min(input.completedMicroseconds, input.totalMicroseconds)
				: input.completedMicroseconds;

		if (this.samples.length === this.head) {
			this.samples.push({ wallMs, mediaUs });
			if (input.status === "running" || mediaUs > 0) {
				this.hasStartedRunning = true;
			}
			return this.lastRtf;
		}

		const last = this.samples[this.samples.length - 1];
		if (mediaUs < last.mediaUs) {
			// Progress restarted (for example after a startup fallback); re-anchor.
			this.samples = [{ wallMs, mediaUs }];
			this.head = 0;
			this.hasStartedRunning = input.status === "running" || mediaUs > 0;
			this.lastRtf = null;
			return null;
		}

		if (mediaUs === 0) {
			if (!this.hasStartedRunning && input.status === "running") {
				this.samples[this.head] = { wallMs, mediaUs: 0 };
				this.hasStartedRunning = true;
			}
			return this.lastRtf;
		}

		this.hasStartedRunning = true;
		if (mediaUs === last.mediaUs) {
			// Unchanged media progress (interleaved audio windows, duplicate native
			// polls, or post-100% finalizing) preserves the latest valid window RTF.
			return this.lastRtf;
		}

		const clampedWallMs = Math.max(wallMs, last.wallMs);
		if (clampedWallMs === last.wallMs && this.samples.length - this.head >= 2) {
			last.mediaUs = mediaUs;
		} else {
			this.samples.push({ wallMs: clampedWallMs, mediaUs });
		}

		const cutoff = clampedWallMs - this.windowMs;
		while (
			this.head + 1 < this.samples.length &&
			this.samples[this.head + 1].wallMs <= cutoff
		) {
			this.head += 1;
		}
		if (this.head >= 64 && this.head * 2 >= this.samples.length) {
			this.samples = this.samples.slice(this.head);
			this.head = 0;
		}

		const first = this.samples[this.head];
		let deltaWallMs: number;
		let deltaMediaUs: number;
		if (first.wallMs < cutoff && this.head + 1 < this.samples.length) {
			const next = this.samples[this.head + 1];
			const spanMs = next.wallMs - first.wallMs;
			const ratio = spanMs > 0 ? (cutoff - first.wallMs) / spanMs : 1;
			const startMediaUs =
				first.mediaUs + (next.mediaUs - first.mediaUs) * ratio;
			deltaWallMs = clampedWallMs - cutoff;
			deltaMediaUs = mediaUs - startMediaUs;
		} else {
			deltaWallMs = clampedWallMs - first.wallMs;
			deltaMediaUs = mediaUs - first.mediaUs;
		}

		if (deltaWallMs > 0 && deltaMediaUs > 0) {
			const rtf = (deltaWallMs * 1000) / deltaMediaUs;
			if (Number.isFinite(rtf) && rtf > 0) {
				this.lastRtf = rtf;
			}
		}
		return this.lastRtf;
	}
}

export function formatExportRtf(rtf: number | null): string {
	if (rtf === null || !Number.isFinite(rtf) || rtf <= 0) return "—";
	if (rtf < 0.01) return "<0.01";
	return rtf.toFixed(2);
}
