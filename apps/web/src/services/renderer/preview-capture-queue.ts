type Capture = {
	readonly id: number;
	readonly key: string;
	readonly controller: AbortController;
	readonly finished: Promise<boolean>;
};

/** One capture may accompany the sole render that owns presentation. */
export class PreviewCaptureQueue {
	private pending: Capture | undefined;
	private ready: Capture | undefined;
	private epoch = 0;

	get generation(): number {
		return this.epoch;
	}

	schedule(
		id: number,
		key: string,
		capture: (signal: AbortSignal) => Promise<void>,
		generation = this.epoch,
	): boolean {
		if (this.pending || generation !== this.epoch) return false;
		this.ready?.controller.abort();
		this.ready = undefined;
		const controller = new AbortController();
		const finished = Promise.resolve()
			.then(async () => {
				await capture(controller.signal);
				return !controller.signal.aborted;
			})
			.catch(() => false);
		this.pending = { id, key, controller, finished };
		return true;
	}

	cancel(): void {
		this.epoch++;
		this.pending?.controller.abort();
		this.ready?.controller.abort();
		this.ready = undefined;
	}

	async consume(key?: string): Promise<number | undefined> {
		if (this.ready) {
			// A display tick can present the same decoded sample more than
			// once. Keep the successor available until the next capture starts.
			if (this.ready.key === key) return this.ready.id;
			this.ready.controller.abort();
			this.ready = undefined;
		}
		const pending = this.pending;
		if (!pending) return undefined;
		const matching = pending.key === key;
		if (!matching) pending.controller.abort();
		const ready = await pending.finished;
		if (this.pending !== pending) return undefined;
		this.pending = undefined;
		if (matching && ready && !pending.controller.signal.aborted) {
			this.ready = pending;
			return pending.id;
		}
	}
}
