import { createPromiseResolvers } from "@/utils/promise";

export type LatestBoundedQueueOptions<T> = {
	/** Maximum operations allowed to run concurrently. */
	concurrency: number;
	/** Stable identity used to coalesce equivalent active, pending, and settled work. */
	key?: (value: T) => string | null;
	/** Release resources held by work discarded before execution. */
	release?: (value: T) => void;
};

type QueueEntry<T> = {
	value: T;
	generation: number;
	key: string | null;
	resolve(completed: boolean): void;
	reject(error: unknown): void;
};

/**
 * Bounded active work plus one replaceable latest pending item.
 *
 * Unlike a serial latest-only queue, this primitive can hide a transport's
 * fixed response latency without allowing an unbounded backlog of stale work.
 */
export class LatestBoundedQueue<T> {
	private readonly active = new Set<Promise<void>>();
	private readonly activeKeys = new Set<string>();
	private pending: QueueEntry<T> | null = null;
	private generation = 0;
	private lastSettledKey: string | null = null;
	private idleResolvers: Array<() => void> = [];

	constructor(
		private readonly run: (
			value: T,
			isCurrent: () => boolean,
		) => Promise<boolean | undefined>,
		private readonly options: LatestBoundedQueueOptions<T>,
	) {
		if (!Number.isSafeInteger(options.concurrency) || options.concurrency < 1) {
			throw new RangeError("LatestBoundedQueue concurrency must be positive");
		}
	}

	submit(value: T): Promise<boolean> {
		const key = this.options.key?.(value) ?? null;
		if (key !== null) {
			if (this.activeKeys.has(key) || this.pending?.key === key) {
				this.release(value);
				return Promise.resolve(false);
			}
			if (
				this.active.size === 0 &&
				this.pending === null &&
				this.lastSettledKey === key
			) {
				this.release(value);
				return Promise.resolve(true);
			}
		}

		const { promise, resolve, reject } = createPromiseResolvers<boolean>();
		const entry: QueueEntry<T> = {
			value,
			generation: this.generation,
			key,
			resolve,
			reject,
		};
		if (this.active.size < this.options.concurrency) {
			this.start(entry);
		} else {
			this.pending?.resolve(false);
			if (this.pending) this.release(this.pending.value);
			this.pending = entry;
		}
		return promise;
	}

	invalidateAndWait(): Promise<void> {
		this.generation++;
		this.lastSettledKey = null;
		if (this.pending) {
			this.pending.resolve(false);
			this.release(this.pending.value);
			this.pending = null;
		}
		return this.waitForIdle();
	}

	clearLastSettledKey(): void {
		this.lastSettledKey = null;
	}

	waitForIdle(): Promise<void> {
		if (this.active.size === 0) return Promise.resolve();
		const { promise, resolve } = createPromiseResolvers<void>();
		this.idleResolvers.push(resolve);
		return promise;
	}

	get isActive(): boolean {
		return this.active.size > 0;
	}

	get activeCount(): number {
		return this.active.size;
	}

	private start(entry: QueueEntry<T>): void {
		if (entry.key !== null) this.activeKeys.add(entry.key);
		let didComplete = false;
		let settledKey: string | null = null;
		let failure: { error: unknown } | null = null;
		const operation = Promise.resolve()
			.then(() =>
				this.run(entry.value, () => entry.generation === this.generation),
			)
			.then(
				(completed) => {
					const current = entry.generation === this.generation;
					didComplete = current && completed !== false;
					if (didComplete) {
						this.lastSettledKey = entry.key;
						settledKey = entry.key;
					}
				},
				(error: unknown) => {
					failure = { error };
					didComplete = false;
				},
			);
		this.active.add(operation);
		void operation.finally(() => {
			this.active.delete(operation);
			if (entry.key !== null) this.activeKeys.delete(entry.key);
			this.promotePending(settledKey);
			this.resolveIdleIfSettled();
			if (failure) {
				entry.reject(failure.error);
			} else {
				entry.resolve(didComplete);
			}
		});
	}

	private promotePending(settledKey: string | null): void {
		if (!this.pending || this.active.size >= this.options.concurrency) return;
		const pending = this.pending;
		this.pending = null;
		if (pending.generation !== this.generation) {
			pending.resolve(false);
			this.release(pending.value);
			return;
		}
		if (
			this.active.size === 0 &&
			pending.key !== null &&
			pending.key === settledKey
		) {
			pending.resolve(true);
			this.release(pending.value);
			return;
		}
		this.start(pending);
	}

	private resolveIdleIfSettled(): void {
		if (this.active.size > 0) return;
		const resolvers = this.idleResolvers;
		this.idleResolvers = [];
		for (const resolve of resolvers) resolve();
	}

	private release(value: T): void {
		try {
			this.options.release?.(value);
		} catch {
			// Resource release must not corrupt queue state.
		}
	}
}
