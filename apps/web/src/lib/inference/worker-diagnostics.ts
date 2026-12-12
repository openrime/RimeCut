import type {
	InferenceWorkerDescriptorIdentity,
	InferenceWorkerDiagnostic,
} from "@rimecut/inference-contract";

export class InferenceWorkerHostError extends Error {
	readonly diagnostic: InferenceWorkerDiagnostic;

	constructor(diagnostic: InferenceWorkerDiagnostic) {
		super(diagnostic.message);
		this.name = "InferenceWorkerHostError";
		this.diagnostic = diagnostic;
	}
}

export function inferenceHostDiagnostic(
	identity: InferenceWorkerDescriptorIdentity,
	code: InferenceWorkerDiagnostic["code"],
	message: string,
): InferenceWorkerDiagnostic {
	return {
		code,
		stage: "capability",
		message,
		recoverable: false,
		providerId: identity.providerId,
		capability: identity.capability,
	};
}
