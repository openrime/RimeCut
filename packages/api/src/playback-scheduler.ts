export type PlaybackDecodeDemand = {
	readonly exact: boolean;
	readonly sequential: boolean;
};

/** Shared, backend-neutral playback state and complete-output scheduling. */
export class PlaybackScheduler<T> extends Array<T> {
	static get [Symbol.species](): ArrayConstructor {
		return Array;
	}

	private active = false;
	private scrub = false;
	private scrubLeases = 0;
	private seekEpoch = 0;
	private presentationEpoch = 0;
	private operationEpoch = 0;

	get playbackActive(): boolean {
		return this.active;
	}

	get scrubbing(): boolean {
		return this.scrub || this.scrubLeases > 0;
	}

	get seekRevision(): number {
		return this.seekEpoch;
	}

	get playbackRevision(): number {
		return this.presentationEpoch;
	}

	get workGeneration(): number {
		return this.operationEpoch;
	}

	setPlaybackActive(active: boolean): void {
		if (this.active && !active) this.presentationEpoch++;
		this.active = active;
	}

	setScrubbing(scrubbing: boolean): void {
		this.scrub = scrubbing;
	}

	beginScrubbing(): () => void {
		this.scrubLeases++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.scrubLeases = Math.max(0, this.scrubLeases - 1);
		};
	}

	invalidateSeek(): number {
		return ++this.seekEpoch;
	}

	beginWork(): number {
		this.seekEpoch++;
		return ++this.operationEpoch;
	}

	invalidateWork(): number {
		this.seekEpoch++;
		return ++this.operationEpoch;
	}

	decodeDemand({
		sought,
		exact = false,
	}: {
		sought: boolean;
		exact?: boolean;
	}): PlaybackDecodeDemand {
		const scrubbing = this.scrubbing;
		const sequential = this.active && !scrubbing && !sought && !exact;
		return {
			exact: exact || !this.active || scrubbing || sought,
			sequential,
		};
	}

	enqueue(output: T): number {
		return super.push(output);
	}

	/** Apply shared admission, leaving resource retirement to the backend. */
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
		const evicted = this.discard(Math.max(1, this.length - capacity + 1));
		this.enqueue(output);
		return { accepted: true, evicted };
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

	/** Select one complete output; a future-only miss leaves the FIFO intact. */
	takeTarget(
		accept: (output: T) => boolean,
		expiredTail: (output: T) => boolean = () => false,
	): { output: T; skipped: T[] } | null {
		let selected = this.findIndex(accept);
		if (selected < 0 && this.length && expiredTail(this[this.length - 1]))
			selected = this.length - 1;
		if (selected < 0) return null;
		const skipped = this.discard(selected);
		const output = this.dequeue();
		return output === undefined ? null : { output, skipped };
	}
}
