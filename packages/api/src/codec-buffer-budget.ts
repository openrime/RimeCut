export interface CodecBufferCost {
	readonly bytesPerOutput: number;
	readonly minimum: number;
	readonly maximum?: number;
	/** Held/renderer-owned outputs that cannot be admitted as lookahead. */
	readonly reservedOutputs?: number;
}

/** One explicit device/backend/workload domain. Minimum decoder progress and
 * cost estimates are supplied by the adapter, not inferred from frame types.
 */
export class CodecBufferBudget {
	private readonly owners = new Map<string, CodecBufferCost>();
	private readonly listeners = new Set<() => void>();
	constructor(private readonly getBytes: () => number) {}

	register(owner: string, cost: CodecBufferCost): number {
		if (
			!Number.isFinite(cost.bytesPerOutput) ||
			cost.bytesPerOutput <= 0 ||
			!Number.isSafeInteger(cost.minimum) ||
			cost.minimum < 0 ||
			(cost.maximum !== undefined &&
				(!Number.isSafeInteger(cost.maximum) || cost.maximum < cost.minimum)) ||
			(cost.reservedOutputs !== undefined &&
				(!Number.isSafeInteger(cost.reservedOutputs) ||
					cost.reservedOutputs < 0))
		) {
			throw new RangeError("Invalid codec buffer cost");
		}
		const old = this.owners.get(owner);
		this.owners.set(owner, { ...cost });
		if (
			!old ||
			old.bytesPerOutput !== cost.bytesPerOutput ||
			old.minimum !== cost.minimum ||
			old.maximum !== cost.maximum ||
			old.reservedOutputs !== cost.reservedOutputs
		)
			this.notify();
		return this.capacity(owner);
	}

	capacity(owner: string): number {
		const cost = this.owners.get(owner);
		if (!cost) return 0;
		let totalCost = 0;
		for (const entry of this.owners.values()) totalCost += entry.bytesPerOutput;
		const bytes = this.getBytes();
		const resident =
			Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes / totalCost) : 0;
		return Math.max(
			cost.minimum,
			Math.min(
				cost.maximum ?? Number.MAX_SAFE_INTEGER,
				resident - (cost.reservedOutputs ?? 0),
			),
		);
	}

	unregister(owner: string): void {
		if (this.owners.delete(owner)) this.notify();
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private notify(): void {
		for (const listener of this.listeners) listener();
	}
}

/** Hard byte and entry admission with idempotent release. */
export class CodecByteBudget {
	private bytes = 0;
	private entries = 0;
	constructor(
		private readonly limit: number,
		private readonly maxEntries = Number.MAX_SAFE_INTEGER,
	) {
		if (
			!Number.isSafeInteger(limit) ||
			limit < 0 ||
			!Number.isSafeInteger(maxEntries) ||
			maxEntries < 1
		)
			throw new RangeError("Invalid codec byte budget");
	}

	reserve(bytes: number): (() => void) | null {
		if (
			!Number.isSafeInteger(bytes) ||
			bytes < 0 ||
			bytes > this.limit - this.bytes ||
			this.entries >= this.maxEntries
		)
			return null;
		this.bytes += bytes;
		this.entries++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.bytes -= bytes;
			this.entries--;
		};
	}

	get usedBytes(): number {
		return this.bytes;
	}
}
