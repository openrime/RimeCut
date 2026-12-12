/**
 * Dev-mode VideoFrame lifecycle tracker.
 *
 * Uses FinalizationRegistry to catch VideoFrames that are garbage-collected
 * without `.close()`. Wraps the decoder output callback so every frame
 * produced by FrameProducer is registered; when `.close()` is called, the
 * tracker is notified. If the FinalizationRegistry fires for a frame whose
 * close was never recorded, it logs the allocation stack so you can trace the
 * exact leak path.
 *
 * Zero cost in production: all exports are no-ops when `__DEV__` is false.
 */

const __DEV__ =
	typeof process !== "undefined" ? process.env.NODE_ENV !== "production" : true;

interface FrameRecord {
	id: number;
	/** Stack trace at creation time — helps identify the decoder/caller. */
	allocStack: string;
}

let nextId = 1;
const records = new Map<number, FrameRecord>();

// WeakRef → record id, so we can look up when GC fires
const frameToId = new WeakMap<VideoFrame, number>();

// FinalizationRegistry fires when a VideoFrame is collected
const registry: FinalizationRegistry<number> | null = __DEV__
	? new FinalizationRegistry<number>((id) => {
			const rec = records.get(id);
			if (!rec) return; // closed normally — already removed by trackClose
			console.warn(
				`[frame-leak-tracker] VideoFrame #${id} was garbage-collected without close().\n` +
					`  Allocated at:\n${rec.allocStack}`,
			);
			records.delete(id);
		})
	: null;

/**
 * Register a newly-decoded VideoFrame for lifecycle tracking.
 * Call this in the decoder output callback, BEFORE pushing to the FIFO.
 */
export function trackFrame(frame: VideoFrame): void {
	if (!registry) return;
	const id = nextId++;
	const allocStack =
		new Error().stack?.split("\n").slice(2, 6).join("\n") ?? "";
	records.set(id, { id, allocStack });
	frameToId.set(frame, id);
	registry.register(frame, id);
}

/**
 * Record that a VideoFrame was properly closed.
 * Call this BEFORE or AFTER `frame.close()` — just ensures the tracker knows.
 */
export function trackClose(frame: VideoFrame): void {
	if (!registry) return;
	const id = frameToId.get(frame);
	if (id === undefined) return;
	records.delete(id);
}

/**
 * Wrap `frame.close()` to automatically track the close event.
 * Returns the SAME frame (no new allocation); just monkey-patches `.close`.
 */
export function wrapFrameClose(frame: VideoFrame): VideoFrame {
	if (!registry) return frame;
	const orig = frame.close.bind(frame);
	frame.close = () => {
		trackClose(frame);
		orig();
	};
	return frame;
}

/** Dev diagnostic: count of tracked frames still open. */
export function openFrameCount(): number {
	if (!registry) return 0;
	return records.size;
}
