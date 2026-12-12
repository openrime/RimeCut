import type {
	InferenceWorkerDescriptor,
	InferenceWorkerDescriptorIdentity,
} from "@rimecut/inference-contract";
import { InferenceWorkerSession } from "./worker-session";
import type { InferenceWorkerRegistry } from "./worker-registry";
import {
	InferenceWorkerHostError,
	inferenceHostDiagnostic,
} from "./worker-diagnostics";

export interface InferenceWorkerHostOptions {
	readonly registry?: InferenceWorkerRegistry;
	readonly sessionId?: () => string;
}

/** Browser-side owner of provider Worker sessions. */
export class InferenceWorkerHost {
	private readonly registry: InferenceWorkerRegistry;
	private readonly sessions = new Set<{
		dispose(): Promise<void>;
		readonly state: string;
	}>();
	private readonly createSessionId: () => string;
	private disposed = false;
	private sequence = 0;

	constructor(
		registry: InferenceWorkerRegistry,
		options: Omit<InferenceWorkerHostOptions, "registry"> = {},
	) {
		this.registry = registry;
		this.createSessionId =
			options.sessionId ??
			(() => `inference-${Date.now().toString(36)}-${++this.sequence}`);
	}

	createSession<TInit, TPayload, TResult>(
		identity: InferenceWorkerDescriptorIdentity,
	): InferenceWorkerSession<TInit, TPayload, TResult> {
		if (this.disposed) {
			throw new InferenceWorkerHostError(
				inferenceHostDiagnostic(
					identity,
					"unsupported-platform",
					"Inference worker host is disposed",
				),
			);
		}
		const descriptor = this.registry.resolve(
			identity.providerId,
			identity.capability,
			identity.modelId,
		) as InferenceWorkerDescriptor<TInit> | undefined;
		if (!descriptor) {
			throw new InferenceWorkerHostError(
				inferenceHostDiagnostic(
					identity,
					"invalid-descriptor",
					`No inference worker descriptor for ${identity.providerId}/${identity.capability}/${identity.modelId ?? ""}`,
				),
			);
		}
		let session: InferenceWorkerSession<TInit, TPayload, TResult>;
		try {
			session = new InferenceWorkerSession<TInit, TPayload, TResult>(
				descriptor,
				this.createSessionId(),
			);
		} catch (error) {
			throw new InferenceWorkerHostError(
				inferenceHostDiagnostic(
					identity,
					"worker-create-failed",
					error instanceof Error ? error.message : String(error),
				),
			);
		}
		for (const tracked of this.sessions) {
			if (tracked.state === "disposed") this.sessions.delete(tracked);
		}
		this.sessions.add(session);
		return session;
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		const sessions = [...this.sessions];
		this.sessions.clear();
		await Promise.all(sessions.map((session) => session.dispose()));
	}
}
