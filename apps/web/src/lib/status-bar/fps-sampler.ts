/**
 * Rolling 1s-window FPS counter.
 *
 * Call {@link FpsSampler.tick} once per event you want to measure (e.g. once
 * per rAF callback, or once per successful preview render). The sampler
 * accumulates ticks and, when a full window has elapsed, recomputes
 * {@link FpsSampler.getFps} and notifies subscribers.
 *
 * Notification frequency is bounded to ~1 Hz regardless of tick rate, so
 * React subscribers do not re-render more than once per second even when
 * the underlying event fires at 60+ Hz.
 */
const WINDOW_MS = 1000;
const DORMANT_WINDOW_MS = WINDOW_MS * 2;

export class FpsSampler {
	private frames = 0;
	private windowStart = performance.now();
	private lastFps = 0;
	private readonly listeners = new Set<() => void>();

	tick(): void {
		const now = performance.now();
		const elapsed = now - this.windowStart;
		if (this.frames === 0 && elapsed >= DORMANT_WINDOW_MS) {
			this.windowStart = now;
			return;
		}
		this.frames++;
		if (elapsed >= WINDOW_MS) {
			this.lastFps = (this.frames * WINDOW_MS) / elapsed;
			this.frames = 0;
			this.windowStart = now;
			this.listeners.forEach((fn) => {
				fn();
			});
		}
	}

	/** Latest computed FPS. Reads before the first full window return 0. */
	getFps(): number {
		return this.lastFps;
	}

	report(fps: number): void {
		const next = Number.isFinite(fps) && fps > 0 ? fps : 0;
		this.frames = 0;
		this.windowStart = performance.now();
		if (Object.is(this.lastFps, next)) return;
		this.lastFps = next;
		this.listeners.forEach((fn) => {
			fn();
		});
	}

	subscribe(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => {
			this.listeners.delete(fn);
		};
	}

	/**
	 * Reset all state — useful for tests. Discards the current partial
	 * window and clears the last computed FPS.
	 */
	reset(): void {
		this.frames = 0;
		this.windowStart = performance.now();
		this.lastFps = 0;
	}
}
