export interface WorkerScopeIdentity {
	sourceRevision: number;
	timeMicroseconds: number;
	sourceKind: string;
	contentRevision?: number;
}

export interface WorkerScopeResult<B extends { close(): void } = ImageBitmap>
	extends WorkerScopeIdentity {
	generation: number;
	sequence: number;
	bitmap: B;
}

export interface WorkerScopeConfiguration {
	generation: number;
	kindsMask: number;
	enabled: boolean;
}

/** Browser scheduling only: capture must snapshot its borrowed frame before awaiting. */
export class WorkerScopeController<
	F,
	B extends { close(): void } = ImageBitmap,
> {
	private configuration: WorkerScopeConfiguration = {
		generation: 0,
		kindsMask: 0,
		enabled: false,
	};
	private epoch = 0;
	private sequence = 0;
	private outstanding: { generation: number; sequence: number } | null = null;
	private inFlight: Promise<void> | null = null;
	private cleanup: Promise<void> | null = null;
	private disposal: Promise<void> | null = null;
	private stopped = false;
	private lastIdentity: WorkerScopeIdentity | null = null;
	private latestRevision: number | null = null;
	private latestContentRevision: number | undefined;
	private lastStarted = Number.NEGATIVE_INFINITY;
	private maxHz = 20;

	constructor(
		private readonly capture: (
			frame: F,
			kindsMask: number,
		) => Promise<B | null>,
		private readonly publish: (result: WorkerScopeResult<B>) => void,
		private readonly release: () => Promise<void>,
		private readonly report: (error: unknown) => void,
	) {}

	configure(configuration: WorkerScopeConfiguration): void {
		if (this.stopped) return;
		const previous = this.configuration;
		const changed =
			previous.generation !== configuration.generation ||
			previous.kindsMask !== configuration.kindsMask ||
			previous.enabled !== configuration.enabled;
		this.configuration = { ...configuration };
		if (
			previous.generation !== configuration.generation ||
			!configuration.enabled
		)
			this.outstanding = null;
		if (changed) {
			this.epoch++;
			this.lastIdentity = null;
			this.lastStarted = Number.NEGATIVE_INFINITY;
		}
		if (previous.enabled && !configuration.enabled) this.drainAndRelease();
	}

	/** Never stores frame or queues work; a later real submit supplies the latest source. */
	submit(frame: F, identity: WorkerScopeIdentity): void {
		this.latestRevision = identity.sourceRevision;
		this.latestContentRevision = identity.contentRevision;
		if (
			this.stopped ||
			!this.configuration.enabled ||
			this.configuration.kindsMask === 0 ||
			this.inFlight ||
			this.cleanup ||
			this.outstanding
		)
			return;
		const started = performance.now();
		if (started - this.lastStarted < 1000 / this.maxHz) return;
		if (
			this.lastIdentity?.sourceRevision === identity.sourceRevision &&
			this.lastIdentity.contentRevision === identity.contentRevision &&
			this.lastIdentity.timeMicroseconds === identity.timeMicroseconds
		)
			return;

		const metadata = { ...identity };
		const { generation, kindsMask } = this.configuration;
		const epoch = this.epoch;
		this.lastIdentity = metadata;
		this.lastStarted = started;
		// Install the drain fence before calling injected code, including sync throws.
		const done = Promise.withResolvers<void>();
		this.inFlight = done.promise;
		try {
			const captured = this.capture(frame, kindsMask);
			void this.complete(
				captured,
				metadata,
				generation,
				epoch,
				started,
				done.resolve,
			);
		} catch (error) {
			this.notify(error);
			this.inFlight = null;
			done.resolve();
		}
	}

	ack(generation: number, sequence: number): void {
		if (
			this.outstanding?.generation === generation &&
			this.outstanding.sequence === sequence
		)
			this.outstanding = null;
	}

	dispose(): Promise<void> {
		if (this.disposal) return this.disposal;
		this.stopped = true;
		this.epoch++;
		this.outstanding = null;
		this.lastIdentity = null;
		this.disposal = this.drainAndRelease();
		return this.disposal;
	}

	private async complete(
		captured: Promise<B | null>,
		identity: WorkerScopeIdentity,
		generation: number,
		epoch: number,
		started: number,
		finish: () => void,
	): Promise<void> {
		let bitmap: B | null = null;
		try {
			bitmap = await captured;
			if (!bitmap) this.lastIdentity = null;
			// End-to-end asynchronous capture latency, NOT GPU/shader timing.
			if (performance.now() - started > 50) {
				this.maxHz = this.maxHz === 20 ? 15 : 10;
			}
			if (
				!bitmap ||
				this.stopped ||
				epoch !== this.epoch ||
				identity.sourceRevision !== this.latestRevision ||
				identity.contentRevision !== this.latestContentRevision
			)
				return;
			const sequence = ++this.sequence;
			this.outstanding = { generation, sequence };
			try {
				this.publish({ ...identity, generation, sequence, bitmap });
				bitmap = null; // Ownership transfers only on successful return.
			} catch (error) {
				this.ack(generation, sequence);
				throw error;
			}
		} catch (error) {
			this.lastIdentity = null;
			this.notify(error);
		} finally {
			try {
				bitmap?.close();
			} catch (error) {
				this.notify(error);
			}
			this.inFlight = null;
			finish();
		}
	}

	private drainAndRelease(): Promise<void> {
		if (this.cleanup) return this.cleanup;
		const done = Promise.withResolvers<void>();
		this.cleanup = done.promise;
		const pending = this.inFlight;
		void (async () => {
			try {
				await pending;
				await this.release();
			} catch (error) {
				this.notify(error);
			} finally {
				this.cleanup = null;
				done.resolve();
			}
		})();
		return done.promise;
	}

	private notify(error: unknown): void {
		try {
			this.report(error);
		} catch {
			// Diagnostics must not turn background scope failure into preview failure.
		}
	}
}
