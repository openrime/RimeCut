/**
 * FIFO for decoded playback outputs. Each item is one complete logical output
 * (a frame or an inseparable stereo pair), so queue operations cannot expose
 * or retire only one eye. Backend-specific owners remain responsible for
 * bounding admission and releasing the resources carried by discarded items.
 */
export class AtomicOutputQueue<T> extends Array<T> {
	static get [Symbol.species](): ArrayConstructor {
		return Array;
	}

	enqueue(output: T): number {
		return super.push(output);
	}

	/**
	 * Shared bounded admission. Backend callers choose whether overflow retires
	 * the oldest complete output or rejects the new output, then release any
	 * returned resources with their own frame/lease owner.
	 */
	enqueueBounded(
		output: T,
		capacity: number,
		overflow: "drop-oldest" | "reject",
	): { accepted: boolean; evicted: T[] } {
		if (!Number.isSafeInteger(capacity) || capacity < 1)
			return { accepted: false, evicted: [] };
		if (this.length < capacity) {
			this.enqueue(output);
			return { accepted: true, evicted: [] };
		}
		if (overflow === "reject") return { accepted: false, evicted: [] };
		const evicted = this.dequeue();
		this.enqueue(output);
		return { accepted: true, evicted: evicted === undefined ? [] : [evicted] };
	}

	dequeue(): T | undefined {
		return super.shift();
	}

	discard(count = this.length): T[] {
		return super.splice(0, count);
	}

	/** Drops complete outputs before the first output accepted by the caller. */
	discardUntil(accept: (output: T) => boolean): T[];
	discardUntil(accept: (output: T) => boolean, keepOnMiss: true): T[] | null;
	discardUntil(accept: (output: T) => boolean, keepOnMiss = false): T[] | null {
		const selected = this.findIndex(accept);
		if (selected < 0 && keepOnMiss) return null;
		return this.discard(selected < 0 ? this.length : selected);
	}

	clear(): T[] {
		return this.discard();
	}
}
