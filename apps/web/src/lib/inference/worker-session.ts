import type {
	InferenceWorkerDescriptor,
	InferenceWorkerJobRequest,
	InferenceWorkerResponse,
} from "@rimecut/inference-contract";
import {
	descriptorMetadata,
	INFERENCE_WORKER_PROTOCOL,
	isInferenceWorkerResponse,
} from "@rimecut/inference-contract";
import type { InferenceWorkerDiagnostic } from "@rimecut/inference-contract";
import {
	InferenceWorkerScheduler,
	releaseInferenceTransfer,
} from "./worker-scheduler";

export type InferenceWorkerSessionState =
	| "starting"
	| "ready"
	| "failed"
	| "disposing"
	| "disposed";

export type InferenceWorkerResult<TResult> = {
	readonly requestId: string;
	readonly payload: TResult;
};

export type InferenceWorkerSessionListener<TResult> = (
	result: InferenceWorkerResult<TResult>,
) => void;

export type InferenceWorkerSessionErrorListener = (
	diagnostic: InferenceWorkerDiagnostic,
) => void;

function isWorkerResponse(value: unknown): value is InferenceWorkerResponse {
	return isInferenceWorkerResponse(value);
}

function makeDiagnostic(
	code: InferenceWorkerDiagnostic["code"],
	stage: InferenceWorkerDiagnostic["stage"],
	message: string,
	providerId: string,
	capability: string,
): InferenceWorkerDiagnostic {
	return { code, stage, message, recoverable: false, providerId, capability };
}

/**
 * Owns exactly one provider Worker. The host never invokes provider code on
 * the page thread; it only exchanges versioned protocol messages.
 */
export class InferenceWorkerSession<
	TInit = unknown,
	TPayload = unknown,
	TResult = unknown,
> {
	private readonly worker: Worker;
	private readonly descriptor: InferenceWorkerDescriptor<TInit>;
	private readonly sessionId: string;
	private readonly scheduler = new InferenceWorkerScheduler<TPayload>();
	private readonly readyPromise: Promise<void>;
	private resolveReady!: () => void;
	private rejectReady!: (error: Error) => void;
	private sequence = 0;
	private listeners = new Set<InferenceWorkerSessionListener<TResult>>();
	private errorListeners = new Set<InferenceWorkerSessionErrorListener>();
	private disposePromise: Promise<void> | null = null;
	private _state: InferenceWorkerSessionState = "starting";

	constructor(descriptor: InferenceWorkerDescriptor<TInit>, sessionId: string) {
		this.descriptor = descriptor;
		this.sessionId = sessionId;
		this.worker = descriptor.createWorker();
		this.readyPromise = new Promise<void>((resolve, reject) => {
			this.resolveReady = resolve;
			this.rejectReady = reject;
		});
		this.worker.onmessage = (event: MessageEvent<unknown>) => {
			this.handleMessage(event.data);
		};
		this.worker.onerror = (event: ErrorEvent) => {
			this.fail(
				makeDiagnostic(
					"worker-crashed",
					"worker",
					event.message || "Inference worker crashed",
					this.descriptor.providerId,
					this.descriptor.capability,
				),
			);
		};
		try {
			this.worker.postMessage({
				type: "init",
				protocol: INFERENCE_WORKER_PROTOCOL,
				sessionId,
				descriptor: descriptorMetadata(descriptor),
			});
		} catch (error) {
			this.worker.onmessage = null;
			this.worker.onerror = null;
			this.worker.terminate();
			throw error;
		}
	}

	get state(): InferenceWorkerSessionState {
		return this._state;
	}

	ready(): Promise<void> {
		return this.readyPromise;
	}

	subscribe(listener: InferenceWorkerSessionListener<TResult>): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	subscribeErrors(listener: InferenceWorkerSessionErrorListener): () => void {
		this.errorListeners.add(listener);
		return () => this.errorListeners.delete(listener);
	}

	submit(payload: TPayload, transfer: Transferable[] = []): string | null {
		if (this._state !== "ready") {
			releaseInferenceTransfer(transfer);
			return null;
		}
		const requestId = `${this.sessionId}:${++this.sequence}`;
		const displaced = this.scheduler.enqueue({ requestId, payload, transfer });
		if (displaced && displaced.requestId !== requestId) {
			releaseInferenceTransfer(displaced.transfer);
		}
		if (this.scheduler.runningRequestId === requestId) {
			this.sendJob({ requestId, payload, transfer });
		}
		return requestId;
	}
	cancel(requestId?: string): void {
		if (this._state === "disposed" || this._state === "disposing") return;
		const running = this.scheduler.runningRequestId;
		const isRunningCancellation =
			running !== null && (requestId === undefined || running === requestId);
		const released = this.scheduler.cancel(requestId, isRunningCancellation);
		for (const job of released) releaseInferenceTransfer(job.transfer);
		if (isRunningCancellation && this.descriptor.supportsCancellation) {
			try {
				this.worker.postMessage({
					type: "cancel",
					protocol: INFERENCE_WORKER_PROTOCOL,
					sessionId: this.sessionId,
					requestId: running,
				});
			} catch (error) {
				this.fail(
					makeDiagnostic(
						"job-failed",
						"job",
						error instanceof Error ? error.message : String(error),
						this.descriptor.providerId,
						this.descriptor.capability,
					),
				);
			}
		}
	}
	async dispose(): Promise<void> {
		if (this.disposePromise) return this.disposePromise;
		if (this._state === "disposed") return;
		this._state = "disposing";
		for (const job of this.scheduler.clear())
			releaseInferenceTransfer(job.transfer);
		this.disposePromise = new Promise<void>((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				this.worker.terminate();
				this.worker.onmessage = null;
				this.worker.onerror = null;
				this.listeners.clear();
				this.errorListeners.clear();
				this._state = "disposed";
				resolve();
			};
			const previous = this.worker.onmessage;
			this.worker.onmessage = (event: MessageEvent<unknown>) => {
				previous?.call(this.worker, event);
				const value = event.data;
				if (
					isWorkerResponse(value) &&
					value.type === "disposed" &&
					value.sessionId === this.sessionId
				) {
					finish();
				}
			};
			try {
				this.worker.postMessage({
					type: "dispose",
					protocol: INFERENCE_WORKER_PROTOCOL,
					sessionId: this.sessionId,
				});
			} catch {
				finish();
				return;
			}
			setTimeout(finish, 250);
		});
		return this.disposePromise;
	}

	private sendJob(job: {
		requestId: string;
		payload: TPayload;
		transfer: Transferable[];
	}): void {
		const message: InferenceWorkerJobRequest<TPayload> = {
			type: "job",
			protocol: INFERENCE_WORKER_PROTOCOL,
			sessionId: this.sessionId,
			requestId: job.requestId,
			payload: job.payload,
		};
		try {
			this.worker.postMessage(message, job.transfer);
		} catch (error) {
			for (const released of this.scheduler.cancel(job.requestId)) {
				releaseInferenceTransfer(released.transfer);
			}
			this.fail(
				makeDiagnostic(
					"job-failed",
					"job",
					error instanceof Error ? error.message : String(error),
					this.descriptor.providerId,
					this.descriptor.capability,
				),
			);
		}
	}

	private handleMessage(raw: unknown): void {
		if (!isWorkerResponse(raw) || raw.sessionId !== this.sessionId) {
			this.fail(
				makeDiagnostic(
					"protocol-error",
					"worker",
					"Malformed or foreign inference worker response",
					this.descriptor.providerId,
					this.descriptor.capability,
				),
			);
			return;
		}
		if (raw.type === "ready") {
			if (this._state !== "starting") return;
			this._state = "ready";
			this.resolveReady();
			return;
		}
		if (raw.type === "error") {
			this.fail(raw.diagnostic);
			return;
		}
		if (raw.type === "result") {
			if (this.scheduler.runningRequestId !== raw.requestId) return;
			for (const listener of this.listeners) {
				listener({ requestId: raw.requestId, payload: raw.payload as TResult });
			}
			const next = this.scheduler.complete(raw.requestId);
			if (next && this._state === "ready") this.sendJob(next);
		}
	}

	private fail(diagnostic: InferenceWorkerDiagnostic): void {
		if (this._state === "disposed" || this._state === "disposing") return;
		this._state = "failed";
		this.rejectReady(new Error(diagnostic.message));
		for (const listener of this.errorListeners) listener(diagnostic);
		for (const job of this.scheduler.clear())
			releaseInferenceTransfer(job.transfer);
	}
}
