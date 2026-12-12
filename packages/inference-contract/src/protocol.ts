import type { InferenceWorkerDiagnostic } from "./diagnostics";
import { isInferenceWorkerDiagnostic } from "./diagnostics";

export const INFERENCE_WORKER_PROTOCOL = "inference-worker/v1" as const;
export type InferenceWorkerProtocol = typeof INFERENCE_WORKER_PROTOCOL;

export interface InferenceWorkerDescriptorMetadata<TInit = unknown> {
	readonly providerId: string;
	readonly capability: string;
	readonly modelId?: string;
	readonly inputContract: string;
	readonly outputContract: string;
	readonly init: TInit;
}

export interface InferenceWorkerRequest<TInit = unknown, TPayload = unknown> {
	readonly type: "init" | "job" | "cancel" | "dispose";
	readonly protocol: InferenceWorkerProtocol;
	readonly sessionId: string;
	readonly descriptor?: InferenceWorkerDescriptorMetadata<TInit>;
	readonly requestId?: string;
	readonly payload?: TPayload;
}

export interface InferenceWorkerInitRequest<TInit = unknown> {
	readonly type: "init";
	readonly protocol: InferenceWorkerProtocol;
	readonly sessionId: string;
	readonly descriptor: InferenceWorkerDescriptorMetadata<TInit>;
}

export interface InferenceWorkerJobRequest<TPayload = unknown> {
	readonly type: "job";
	readonly protocol: InferenceWorkerProtocol;
	readonly sessionId: string;
	readonly requestId: string;
	readonly payload: TPayload;
}

export interface InferenceWorkerCancelRequest {
	readonly type: "cancel";
	readonly protocol: InferenceWorkerProtocol;
	readonly sessionId: string;
	readonly requestId: string;
}

export interface InferenceWorkerDisposeRequest {
	readonly type: "dispose";
	readonly protocol: InferenceWorkerProtocol;
	readonly sessionId: string;
}

export type InferenceWorkerResponse<TResult = unknown> =
	| {
			type: "ready";
			protocol: InferenceWorkerProtocol;
			sessionId: string;
	  }
	| {
			type: "result";
			protocol: InferenceWorkerProtocol;
			sessionId: string;
			requestId: string;
			payload: TResult;
	  }
	| {
			type: "error";
			protocol: InferenceWorkerProtocol;
			sessionId: string;
			requestId?: string;
			diagnostic: InferenceWorkerDiagnostic;
	  }
	| {
			type: "disposed";
			protocol: InferenceWorkerProtocol;
			sessionId: string;
	  };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function hasIdentity(value: Record<string, unknown>): boolean {
	return (
		value.protocol === INFERENCE_WORKER_PROTOCOL &&
		isNonEmptyString(value.sessionId)
	);
}

function isDescriptor(
	value: unknown,
): value is InferenceWorkerDescriptorMetadata {
	if (!isRecord(value)) return false;
	return (
		isNonEmptyString(value.providerId) &&
		isNonEmptyString(value.capability) &&
		isNonEmptyString(value.inputContract) &&
		isNonEmptyString(value.outputContract) &&
		Object.hasOwn(value, "init")
	);
}

export function isInferenceWorkerRequest(
	value: unknown,
): value is InferenceWorkerRequest {
	if (!isRecord(value) || !hasIdentity(value) || typeof value.type !== "string")
		return false;
	switch (value.type) {
		case "init":
			return isDescriptor(value.descriptor);
		case "job":
			return (
				isNonEmptyString(value.requestId) && Object.hasOwn(value, "payload")
			);
		case "cancel":
			return isNonEmptyString(value.requestId);
		case "dispose":
			return true;
		default:
			return false;
	}
}

export function isInferenceWorkerResponse(
	value: unknown,
): value is InferenceWorkerResponse {
	if (!isRecord(value) || !hasIdentity(value) || typeof value.type !== "string")
		return false;
	switch (value.type) {
		case "ready":
		case "disposed":
			return true;
		case "result":
			return (
				isNonEmptyString(value.requestId) && Object.hasOwn(value, "payload")
			);
		case "error":
			return (
				isInferenceWorkerDiagnostic(value.diagnostic) &&
				(value.requestId === undefined || isNonEmptyString(value.requestId))
			);
		default:
			return false;
	}
}
