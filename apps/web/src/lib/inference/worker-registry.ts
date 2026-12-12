import {
	descriptorIdentity,
	type InferenceWorkerDescriptor,
} from "@rimecut/inference-contract";

export class InferenceWorkerRegistry {
	private readonly descriptors = new Map<string, InferenceWorkerDescriptor>();

	register(descriptor: InferenceWorkerDescriptor): void {
		if (descriptor.protocol !== "inference-worker/v1") {
			throw new Error(
				`Unsupported inference worker protocol: ${descriptor.protocol}`,
			);
		}
		if (!descriptor.providerId || !descriptor.capability) {
			throw new Error(
				"Inference worker descriptor requires provider and capability",
			);
		}
		if (!descriptor.inputContract || !descriptor.outputContract) {
			throw new Error(
				"Inference worker descriptor requires input and output contracts",
			);
		}
		if (descriptor.maxConcurrentJobs !== 1) {
			throw new Error(
				"Inference worker descriptors must use one concurrent job",
			);
		}
		const identity = descriptorIdentity(descriptor);
		if (this.descriptors.has(identity)) {
			throw new Error(`Duplicate inference worker descriptor: ${identity}`);
		}
		this.descriptors.set(identity, descriptor);
	}
	resolve(
		providerId: string,
		capability: string,
		modelId?: string,
	): InferenceWorkerDescriptor | undefined {
		return this.descriptors.get(
			[providerId, capability, modelId ?? ""].join("\u0000"),
		);
	}

	unregister(providerId: string): void {
		for (const [identity, descriptor] of this.descriptors) {
			if (descriptor.providerId === providerId)
				this.descriptors.delete(identity);
		}
	}

	clear(): void {
		this.descriptors.clear();
	}

	list(): readonly InferenceWorkerDescriptor[] {
		return [...this.descriptors.values()];
	}
}
