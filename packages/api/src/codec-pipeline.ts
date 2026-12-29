/** One active operation and one replaceable request, scoped to a decoder owner.
 * Cancellation revokes publication authority; drain still waits for active IO.
 */
export class CodecWorkQueue {
	private revision = 0;
	private active = false;
	private pending: { execute(): Promise<void>; cancel(): void } | null = null;
	private readonly waiters = new Set<() => void>();

	runLatest<T>(
		run: (isCurrent: () => boolean) => Promise<T>,
		cancelled: T,
	): Promise<T> {
		const revision = ++this.revision;
		const isCurrent = () => revision === this.revision;
		return new Promise<T>((resolve, reject) => {
			this.pending?.cancel();
			this.pending = {
				cancel: () => resolve(cancelled),
				execute: async () => {
					try {
						const result = isCurrent() ? await run(isCurrent) : cancelled;
						this.finish();
						resolve(result);
					} catch (error) {
						this.finish();
						reject(error);
					}
				},
			};
			this.pump();
		});
	}

	invalidate(): void {
		this.revision++;
		this.pending?.cancel();
		this.pending = null;
		this.notifyIdle();
	}

	get busy(): boolean {
		return this.active || this.pending !== null;
	}

	async drain(): Promise<void> {
		if (!this.busy) return;
		await new Promise<void>((resolve) => this.waiters.add(resolve));
	}

	private pump(): void {
		if (this.active || !this.pending) return;
		const next = this.pending;
		this.pending = null;
		this.active = true;
		void next.execute();
	}

	private finish(): void {
		this.active = false;
		this.pump();
		this.notifyIdle();
	}

	private notifyIdle(): void {
		if (this.busy) return;
		for (const resolve of this.waiters) resolve();
		this.waiters.clear();
	}
}

interface ScopedCodecResource {
	readonly release: () => void | Promise<void>;
	frame: number;
}

/** One workload's logical resource ledger; GPU handles and fence waits stay
 * in release callbacks. Failed retirements remain owned and can be retried.
 * The owner serializes beginFrame/use/retirement with its frame preparation.
 */
export class CodecResourceScope<K> {
	private frame = 0;
	private readonly owned = new Map<K, ScopedCodecResource>();
	private retirement: Promise<void> = Promise.resolve();

	beginFrame(): void {
		this.frame++;
	}

	use(key: K, release: () => void | Promise<void>): void {
		const existing = this.owned.get(key);
		if (existing) existing.frame = this.frame;
		else this.owned.set(key, { release, frame: this.frame });
	}

	forget(key: K): void {
		this.owned.delete(key);
	}

	get size(): number {
		return this.owned.size;
	}

	async retireUnused(): Promise<void> {
		await this.retireWhere((_, record) => record.frame !== this.frame);
	}

	async releaseMatching(matches: (key: K) => boolean): Promise<void> {
		await this.retireWhere((key) => matches(key));
	}

	async dispose(): Promise<void> {
		await this.retireWhere(() => true);
	}

	private retireWhere(
		matches: (key: K, value: ScopedCodecResource) => boolean,
	): Promise<void> {
		const operation = this.retirement.then(() => this.releaseWhere(matches));
		this.retirement = operation.catch(() => {});
		return operation;
	}

	private async releaseWhere(
		matches: (key: K, value: ScopedCodecResource) => boolean,
	): Promise<void> {
		const pending = [...this.owned].filter(([key, value]) =>
			matches(key, value),
		);
		const results = await Promise.allSettled(
			pending.map(async ([key, record]) => {
				await record.release();
				if (this.owned.get(key) === record) this.owned.delete(key);
			}),
		);
		const failures = results.flatMap((result) =>
			result.status === "rejected" ? [result.reason] : [],
		);
		if (failures.length)
			throw new AggregateError(failures, "Codec resource retirement failed");
	}
}
