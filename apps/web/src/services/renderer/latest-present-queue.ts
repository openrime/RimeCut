import { createPromiseResolvers } from "@/utils/promise";

type PrefetchEntry<T, TPrefetch> = {
	value: T;
	promise: Promise<TPrefetch | null>;
	resolve(value: TPrefetch | null): void;
	abort: AbortController;
	cancelled: boolean;
};

type PendingPresent<T, TPrefetch> = {
	value: T;
	resolve(presented: boolean): void;
	generation: number;
	key: string | null;
	prefetch: PrefetchEntry<T, TPrefetch> | null;
};

export type LatestPresentQueueSnapshot = {
	active: boolean;
	pending: number;
	prefetchActive: boolean;
	prefetchQueued: number;
	generation: number;
	activeKey: string | null;
	lastSettledKey: string | null;
};
export type LatestPresentQueueOptions<T, TPrefetch> = {
	/** Return the source-equivalent identity for async work, or null to disable deduplication. */
	key?: (value: T) => string | null;
	/** Release a descriptor that was rejected before its present callback ran. */
	release?: (value: T) => void;
	/** Prefetch pending work without borrowing the active present runtime. */
	prefetch?: (value: T, signal: AbortSignal) => Promise<TPrefetch>;
};
/** One active present plus a FIFO pending queue. */
export class LatestPresentQueue<T, TPrefetch = never> {
	private active = false;
	private pending: PendingPresent<T, TPrefetch>[] = [];
	private generation = 0;
	private lastSettledKey: string | null = null;
	private idleResolvers: Array<() => void> = [];
	private prefetchActive: PrefetchEntry<T, TPrefetch> | null = null;
	private prefetchQueued: PrefetchEntry<T, TPrefetch>[] = [];

	constructor(
		private readonly present: (
			value: T,
			isCurrent: () => boolean,
			prefetched: Promise<TPrefetch | null> | null,
		) => Promise<boolean | undefined>,
		private readonly options: LatestPresentQueueOptions<T, TPrefetch> = {},
	) {}

	submit(value: T): Promise<boolean> {
		const key = this.options.key?.(value) ?? null;
		if (key !== null) {
			if (this.activeEntry?.key === key) {
				this.release(value);
				return Promise.resolve(false);
			}
			if (this.pending.some((entry) => entry.key === key)) {
				this.release(value);
				return Promise.resolve(false);
			}
			if (this.lastSettledKey === key) {
				this.release(value);
				return Promise.resolve(true);
			}
		}
		return new Promise((resolve) => {
			if (this.active) {
				const pending: PendingPresent<T, TPrefetch> = {
					value,
					resolve,
					generation: this.generation,
					key,
					prefetch: this.queuePrefetch(value),
				};
				this.pending.push(pending);
				return;
			}
			this.start({
				value,
				resolve,
				generation: this.generation,
				key,
				prefetch: null,
			});
		});
	}

	/**
	 * Discard queued work and prevent the active operation from starting any
	 * post-present work after it returns.
	 */
	invalidateAndWait(): Promise<void> {
		this.generation++;
		if (this.activeEntry) this.cancelPrefetch(this.activeEntry.prefetch);
		for (const pending of this.pending) {
			pending.resolve(false);
			this.releaseEntry(pending);
		}
		this.pending = [];
		return this.waitForIdle();
	}

	waitForIdle(): Promise<void> {
		if (
			!this.active &&
			!this.prefetchActive &&
			this.prefetchQueued.length === 0
		)
			return Promise.resolve();
		const { promise, resolve } = createPromiseResolvers<void>();
		this.idleResolvers.push(resolve);
		return promise;
	}
	get isActive(): boolean {
		return this.active;
	}
	get isAtCapacity(): boolean {
		return this.active && this.pending.length >= 1;
	}

	debugSnapshot(): LatestPresentQueueSnapshot {
		return {
			active: this.active,
			pending: this.pending.length,
			prefetchActive: this.prefetchActive !== null,
			prefetchQueued: this.prefetchQueued.length,
			generation: this.generation,
			activeKey: this.activeEntry?.key ?? null,
			lastSettledKey: this.lastSettledKey,
		};
	}

	private start(entry: PendingPresent<T, TPrefetch>): void {
		this.active = true;
		this.activeEntry = entry;
		void Promise.resolve()
			.then(() =>
				this.present(
					entry.value,
					() => entry.generation === this.generation,
					entry.prefetch?.promise ?? null,
				),
			)
			.then(
				(presented) => this.finish(entry, presented !== false),
				() => this.finish(entry, false),
			);
	}

	private finish(
		entry: PendingPresent<T, TPrefetch>,
		presented: boolean,
	): void {
		this.cancelPrefetch(entry.prefetch);
		entry.resolve(presented);
		if (presented && entry.key !== null) this.lastSettledKey = entry.key;
		const pending = this.pending.shift();
		if (pending) {
			this.start(pending);
			return;
		}
		this.active = false;
		this.activeEntry = null;
		this.resolveIdleIfSettled();
	}

	private activeEntry: PendingPresent<T, TPrefetch> | null = null;

	private queuePrefetch(value: T): PrefetchEntry<T, TPrefetch> | null {
		if (!this.options.prefetch) return null;
		let resolve!: (value: TPrefetch | null) => void;
		const promise = new Promise<TPrefetch | null>((settle) => {
			resolve = settle;
		});
		const entry: PrefetchEntry<T, TPrefetch> = {
			value,
			promise,
			resolve,
			abort: new AbortController(),
			cancelled: false,
		};
		this.prefetchQueued.push(entry);
		this.pumpPrefetch();
		return entry;
	}

	private pumpPrefetch(): void {
		const prefetch = this.options.prefetch;
		if (this.prefetchActive || !prefetch) return;
		const entry = this.prefetchQueued.shift();
		if (!entry) return;
		if (entry.cancelled) {
			this.pumpPrefetch();
			return;
		}
		this.prefetchActive = entry;
		let operation: Promise<TPrefetch>;
		try {
			operation = prefetch(entry.value, entry.abort.signal);
		} catch (error) {
			operation = Promise.reject(error);
		}
		void operation
			.then(
				(value) => entry.resolve(entry.cancelled ? null : value),
				() => entry.resolve(null),
			)
			.finally(() => {
				if (this.prefetchActive === entry) this.prefetchActive = null;
				this.pumpPrefetch();
				this.resolveIdleIfSettled();
			});
	}

	private resolveIdleIfSettled(): void {
		if (this.active || this.prefetchActive || this.prefetchQueued.length > 0)
			return;
		const resolvers = this.idleResolvers;
		this.idleResolvers = [];
		for (const resolve of resolvers) resolve();
	}

	private cancelPrefetch(entry: PrefetchEntry<T, TPrefetch> | null): void {
		if (!entry || entry.cancelled) return;
		entry.cancelled = true;
		entry.abort.abort();
		entry.resolve(null);
		const index = this.prefetchQueued.indexOf(entry);
		if (index >= 0) this.prefetchQueued.splice(index, 1);
	}

	private releaseEntry(entry: PendingPresent<T, TPrefetch>): void {
		this.cancelPrefetch(entry.prefetch);
		this.release(entry.value);
	}

	private release(value: T): void {
		try {
			this.options.release?.(value);
		} catch {
			// Resource release must never alter queue state.
		}
	}
}
