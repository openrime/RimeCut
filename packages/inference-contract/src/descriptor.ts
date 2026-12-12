import type { InferenceWorkerProtocol } from "./protocol";

export interface InferenceWorkerDescriptor<TInit = unknown> {
	readonly protocol: InferenceWorkerProtocol;
	readonly providerId: string;
	readonly capability: string;
	readonly modelId?: string;
	readonly inputContract: string;
	readonly outputContract: string;
	readonly createWorker: () => Worker;
	readonly createInit: () => TInit;
	readonly supportsCancellation: boolean;
	readonly maxConcurrentJobs: 1;
	readonly compatibility?: Readonly<Record<string, string>>;
}

export interface InferenceWorkerDescriptorIdentity {
	readonly providerId: string;
	readonly capability: string;
	readonly modelId?: string;
}

export function descriptorIdentity(
	descriptor: InferenceWorkerDescriptor,
): string {
	return [
		descriptor.providerId,
		descriptor.capability,
		descriptor.modelId ?? "",
	].join("\u0000");
}

export function descriptorMetadata<TInit>(
	descriptor: InferenceWorkerDescriptor<TInit>,
) {
	return {
		providerId: descriptor.providerId,
		capability: descriptor.capability,
		...(descriptor.modelId === undefined
			? {}
			: { modelId: descriptor.modelId }),
		inputContract: descriptor.inputContract,
		outputContract: descriptor.outputContract,
		init: descriptor.createInit(),
	};
}
