import { SCOPE_KINDS } from "./types";
import type {
	ScopeFrame,
	ScopeKind,
	ScopeResultListener,
	ScopeWorkerSource,
} from "./types";

function isSessionDisposedError(error: unknown): boolean {
	if (error instanceof Error && error.message === "session-disposed") {
		return true;
	}
	if (typeof error === "object" && error !== null && "code" in error) {
		return (error as { code?: unknown }).code === "session-disposed";
	}
	return false;
}

/** Main owns UI configuration and bitmap presentation, never pixel analysis. */
export class ScopeService {
	private source: ScopeWorkerSource | null = null;
	private subscription: { unsubscribe(): void } | null = null;
	private attached = false;
	private generation = 0;
	private rafId = 0;
	private lastSequence = 0;
	private resourceEpoch = -1;
	private expectedRevision: number | null = null;
	private signature = "";
	private revision = 0;
	private seekEpoch = 0;
	private pending: { frame: ScopeFrame; owner: ScopeWorkerSource } | null =
		null;
	private listeners = new Map<ScopeKind, Set<ScopeResultListener>>();

	constructor(
		private readonly schedule: (callback: FrameRequestCallback) => number = (
			callback,
		) => requestAnimationFrame(callback),
		private readonly cancel: (id: number) => void = (id) =>
			cancelAnimationFrame(id),
	) {}

	setWorkerSource(source: ScopeWorkerSource | null): void {
		if (source === this.source) return;
		const previousSource = this.source;
		const previousGeneration = this.generation;
		this.clearPending();
		try {
			this.subscription?.unsubscribe();
		} catch (error) {
			if (!isSessionDisposedError(error)) {
				console.warn("[scopes] Worker unsubscribe failed", error);
			}
		}
		this.subscription = null;
		this.source = null;
		this.resourceEpoch = -1;
		this.generation++;
		this.lastSequence = 0;
		this.configureSource(previousSource, false, previousGeneration);
		if (!source) return;
		try {
			this.subscription = source.subscribeScopeFrames((frame) =>
				this.accept(frame, source),
			);
			this.source = source;
			this.configure(this.attached);
		} catch (error) {
			this.subscription = null;
			this.source = null;
			if (!isSessionDisposedError(error)) {
				console.warn("[scopes] Worker subscription unavailable", error);
			}
		}
	}

	/** Seek invalidates a delivered bitmap before the next render can complete. */
	invalidateSource(): void {
		this.seekEpoch++;
		this.expectSource(++this.revision);
	}

	sourceRevision(signature: string): number {
		const key = `${this.seekEpoch}:${signature}`;
		if (key !== this.signature) {
			this.signature = key;
			this.expectSource(++this.revision);
		}
		return this.revision;
	}

	expectSource(revision: number): void {
		if (this.expectedRevision === revision) return;
		this.expectedRevision = revision;
		this.clearPending();
	}

	attach(): void {
		if (this.attached) return;
		this.attached = true;
		this.generation++;
		this.lastSequence = 0;
		this.configure(true);
	}

	detach(): void {
		if (!this.attached) return;
		this.attached = false;
		this.generation++;
		this.configure(false);
		this.clearPending();
	}

	subscribe(kind: ScopeKind, listener: ScopeResultListener): () => void {
		let listeners = this.listeners.get(kind);
		if (!listeners) {
			listeners = new Set();
			this.listeners.set(kind, listeners);
		}
		listeners.add(listener);
		this.configure(this.attached);
		return () => {
			listeners.delete(listener);
			if (listeners.size === 0) this.listeners.delete(kind);
			this.configure(this.attached);
		};
	}

	private configure(enabled: boolean): void {
		this.configureSource(this.source, enabled, this.generation);
	}

	private configureSource(
		source: ScopeWorkerSource | null,
		enabled: boolean,
		generation: number,
	): void {
		if (!source) return;
		let kindsMask = 0;
		for (let index = 0; index < SCOPE_KINDS.length; index++) {
			if (this.listeners.has(SCOPE_KINDS[index])) kindsMask |= 1 << index;
		}
		try {
			void Promise.resolve(
				source.configureScopes("preview", {
					enabled,
					generation,
					kindsMask,
				}),
			).catch((error: unknown) => {
				if (!isSessionDisposedError(error)) {
					console.warn("[scopes] Worker configuration unavailable", error);
				}
			});
		} catch (error) {
			if (!isSessionDisposedError(error)) {
				console.warn("[scopes] Worker configuration unavailable", error);
			}
		}
	}

	private accept(frame: ScopeFrame, owner: ScopeWorkerSource): void {
		if (
			!this.attached ||
			owner !== this.source ||
			frame.surfaceId !== "preview" ||
			frame.generation !== this.generation ||
			frame.resourceEpoch < this.resourceEpoch ||
			(this.expectedRevision !== null &&
				frame.sourceRevision !== this.expectedRevision) ||
			(frame.resourceEpoch === this.resourceEpoch &&
				frame.sequence <= this.lastSequence)
		) {
			this.release(frame, owner);
			return;
		}
		this.resourceEpoch = frame.resourceEpoch;
		this.lastSequence = frame.sequence;
		if (this.pending) this.release(this.pending.frame, this.pending.owner);
		this.pending = { frame, owner };
		if (!this.rafId) this.rafId = this.schedule(() => this.present());
	}

	private present(): void {
		this.rafId = 0;
		const pending = this.pending;
		this.pending = null;
		if (!pending) return;
		try {
			for (let index = 0; index < SCOPE_KINDS.length; index++) {
				const kind = SCOPE_KINDS[index];
				for (const listener of this.listeners.get(kind) ?? []) {
					try {
						listener({
							kind,
							width: 320,
							height: 320,
							sourceX: index * 320,
							bitmap: pending.frame.bitmap,
						});
					} catch (error) {
						console.error("[scopes] presentation failed", error);
					}
				}
			}
		} finally {
			this.release(pending.frame, pending.owner);
		}
	}

	private clearPending(): void {
		if (this.rafId) this.cancel(this.rafId);
		this.rafId = 0;
		if (this.pending) this.release(this.pending.frame, this.pending.owner);
		this.pending = null;
	}

	private release(frame: ScopeFrame, owner: ScopeWorkerSource): void {
		try {
			frame.bitmap.close();
		} finally {
			try {
				owner.acknowledgeScopeFrame(
					frame.surfaceId,
					frame.generation,
					frame.sequence,
					frame.resourceEpoch,
				);
			} catch (error) {
				if (!isSessionDisposedError(error)) {
					console.warn("[scopes] Frame acknowledgement failed", error);
				}
			}
		}
	}
}

export const scopeService = new ScopeService();
