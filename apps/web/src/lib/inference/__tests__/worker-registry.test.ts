import { describe, expect, test } from "bun:test";
import {
	INFERENCE_WORKER_PROTOCOL,
	type InferenceWorkerDescriptor,
} from "@rimecut/inference-contract";
import { InferenceWorkerRegistry } from "../worker-registry";

function descriptor(
	overrides: Partial<InferenceWorkerDescriptor> = {},
): InferenceWorkerDescriptor {
	return {
		protocol: INFERENCE_WORKER_PROTOCOL,
		providerId: "org.example.yolo",
		capability: "compute.tracking.track/v1",
		modelId: "yolov8n",
		inputContract: "frame.image-bitmap/v1",
		outputContract: "tracking.updates/v1",
		createWorker: () => ({}) as Worker,
		createInit: () => ({ modelUrl: "/models/yolo.onnx" }),
		supportsCancellation: true,
		maxConcurrentJobs: 1,
		...overrides,
	};
}

describe("InferenceWorkerRegistry", () => {
	test("registers and resolves a descriptor by capability and model", () => {
		const registry = new InferenceWorkerRegistry();
		const value = descriptor();
		registry.register(value);
		expect(
			registry.resolve(value.providerId, value.capability, value.modelId),
		).toBe(value);
	});

	test("rejects duplicate identity and incompatible descriptors", () => {
		const registry = new InferenceWorkerRegistry();
		registry.register(descriptor());
		expect(() => registry.register(descriptor())).toThrow(/duplicate/i);
		expect(() =>
			registry.register(
				descriptor({ protocol: "inference-worker/v2" as never }),
			),
		).toThrow(/protocol/i);
		expect(() =>
			registry.register(descriptor({ maxConcurrentJobs: 2 as 1 })),
		).toThrow(/concurrent/i);
	});

	test("unregisters one provider without removing another", () => {
		const registry = new InferenceWorkerRegistry();
		const first = descriptor();
		const second = descriptor({ providerId: "org.example.other" });
		registry.register(first);
		registry.register(second);
		registry.unregister(first.providerId);
		expect(
			registry.resolve(first.providerId, first.capability, first.modelId),
		).toBeUndefined();
		expect(
			registry.resolve(second.providerId, second.capability, second.modelId),
		).toBe(second);
	});
});
