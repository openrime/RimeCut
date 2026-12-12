export const INFERENCE_WORKER_DIAGNOSTIC_CODES = [
	"unsupported-platform",
	"invalid-descriptor",
	"worker-create-failed",
	"worker-crashed",
	"protocol-error",
	"runtime-initialization-failed",
	"job-failed",
	"job-timeout",
	"dispose-timeout",
] as const;

export type InferenceWorkerDiagnosticCode =
	(typeof INFERENCE_WORKER_DIAGNOSTIC_CODES)[number];
export type InferenceWorkerDiagnosticStage =
	| "capability"
	| "worker"
	| "runtime"
	| "job"
	| "lifecycle";

export interface InferenceWorkerDiagnostic {
	readonly code: InferenceWorkerDiagnosticCode;
	readonly stage: InferenceWorkerDiagnosticStage;
	readonly message: string;
	readonly recoverable: boolean;
	readonly providerId?: string;
	readonly capability?: string;
}

export function isInferenceWorkerDiagnostic(
	value: unknown,
): value is InferenceWorkerDiagnostic {
	if (typeof value !== "object" || value === null) return false;
	const diagnostic = value as Record<string, unknown>;
	return (
		typeof diagnostic.code === "string" &&
		INFERENCE_WORKER_DIAGNOSTIC_CODES.includes(
			diagnostic.code as InferenceWorkerDiagnosticCode,
		) &&
		typeof diagnostic.stage === "string" &&
		["capability", "worker", "runtime", "job", "lifecycle"].includes(
			diagnostic.stage,
		) &&
		typeof diagnostic.message === "string" &&
		typeof diagnostic.recoverable === "boolean" &&
		(diagnostic.providerId === undefined ||
			typeof diagnostic.providerId === "string") &&
		(diagnostic.capability === undefined ||
			typeof diagnostic.capability === "string")
	);
}
