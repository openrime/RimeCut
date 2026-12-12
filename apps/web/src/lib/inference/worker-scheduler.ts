import type { InferenceWorkerDiagnostic } from "@rimecut/inference-contract";

export interface ScheduledInferenceJob<TPayload> {
	readonly requestId: string;
	readonly payload: TPayload;
	readonly transfer: Transferable[];
}

/** Bounded one-running/one-pending queue used by every inference session. */
export class InferenceWorkerScheduler<TPayload> {
	private running: ScheduledInferenceJob<TPayload> | null = null;
	private pending: ScheduledInferenceJob<TPayload> | null = null;

	enqueue(
		job: ScheduledInferenceJob<TPayload>,
	): ScheduledInferenceJob<TPayload> | null {
		if (this.running === null) {
			this.running = job;
			return job;
		}
		const replaced = this.pending;
		this.pending = job;
		return replaced;
	}

	complete(requestId: string): ScheduledInferenceJob<TPayload> | null {
		if (this.running?.requestId !== requestId) return null;
		this.running = null;
		const next = this.pending;
		this.pending = null;
		if (next) this.running = next;
		return next;
	}

	cancel(
		requestId?: string,
		retainRunning = false,
	): ScheduledInferenceJob<TPayload>[] {
		const released: ScheduledInferenceJob<TPayload>[] = [];
		if (requestId === undefined) {
			if (this.running && !retainRunning) released.push(this.running);
			if (this.pending) released.push(this.pending);
			if (!retainRunning) this.running = null;
			this.pending = null;
			return released;
		}
		if (this.running?.requestId === requestId && !retainRunning) {
			released.push(this.running);
			this.running = null;
		}
		if (this.pending?.requestId === requestId) {
			released.push(this.pending);
			this.pending = null;
		}
		return released;
	}

	clear(): ScheduledInferenceJob<TPayload>[] {
		return this.cancel();
	}

	get runningRequestId(): string | null {
		return this.running?.requestId ?? null;
	}

	get pendingRequestId(): string | null {
		return this.pending?.requestId ?? null;
	}
}

/** Close transferable media objects that remained host-owned after replacement. */
export function releaseInferenceTransfer(
	transfer: readonly Transferable[],
): void {
	for (const value of transfer) {
		const tag = Object.prototype.toString.call(value);
		const isImageBitmap =
			(typeof ImageBitmap !== "undefined" && value instanceof ImageBitmap) ||
			tag === "[object ImageBitmap]";
		const isVideoFrame =
			(typeof VideoFrame !== "undefined" && value instanceof VideoFrame) ||
			tag === "[object VideoFrame]";
		if (isImageBitmap || isVideoFrame) {
			(value as ImageBitmap | VideoFrame).close();
		}
	}
}
export function schedulerDiagnostic(
	message: string,
	providerId?: string,
	capability?: string,
): InferenceWorkerDiagnostic {
	return {
		code: "protocol-error",
		stage: "worker",
		message,
		recoverable: false,
		...(providerId === undefined ? {} : { providerId }),
		...(capability === undefined ? {} : { capability }),
	};
}
