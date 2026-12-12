import { describe, expect, test } from "bun:test";
import {
	INFERENCE_WORKER_PROTOCOL,
	isInferenceWorkerRequest,
	isInferenceWorkerResponse,
	type InferenceWorkerRequest,
	type InferenceWorkerResponse,
} from "../protocol";

describe("inference worker protocol", () => {
	test("accepts every lifecycle request with opaque provider payloads", () => {
		const requests: InferenceWorkerRequest[] = [
			{
				type: "init",
				protocol: INFERENCE_WORKER_PROTOCOL,
				sessionId: "session-1",
				descriptor: {
					providerId: "org.example.detector",
					capability: "compute.example.detect/v1",
					modelId: "example-model",
					inputContract: "frame/image-bitmap/v1",
					outputContract: "detections/v1",
					init: { modelUrl: "/models/example.onnx" },
				},
			},
			{
				type: "job",
				protocol: INFERENCE_WORKER_PROTOCOL,
				sessionId: "session-1",
				requestId: "request-1",
				payload: { frame: 12, source: { kind: "image-bitmap" } },
			},
			{
				type: "cancel",
				protocol: INFERENCE_WORKER_PROTOCOL,
				sessionId: "session-1",
				requestId: "request-1",
			},
			{
				type: "dispose",
				protocol: INFERENCE_WORKER_PROTOCOL,
				sessionId: "session-1",
			},
		];

		for (const request of requests) {
			expect(isInferenceWorkerRequest(request)).toBe(true);
		}
	});

	test("accepts lifecycle responses and preserves opaque result payloads", () => {
		const responses: InferenceWorkerResponse[] = [
			{
				type: "ready",
				protocol: INFERENCE_WORKER_PROTOCOL,
				sessionId: "session-1",
			},
			{
				type: "result",
				protocol: INFERENCE_WORKER_PROTOCOL,
				sessionId: "session-1",
				requestId: "request-1",
				payload: { detections: [{ score: 0.9 }] },
			},
			{
				type: "error",
				protocol: INFERENCE_WORKER_PROTOCOL,
				sessionId: "session-1",
				requestId: "request-1",
				diagnostic: {
					code: "runtime-initialization-failed",
					stage: "runtime",
					message: "runtime unavailable",
					recoverable: false,
				},
			},
			{
				type: "disposed",
				protocol: INFERENCE_WORKER_PROTOCOL,
				sessionId: "session-1",
			},
		];

		for (const response of responses) {
			expect(isInferenceWorkerResponse(response)).toBe(true);
		}
	});

	test("rejects wrong protocol, missing identity, and malformed diagnostics", () => {
		expect(
			isInferenceWorkerRequest({
				type: "dispose",
				protocol: "inference-worker/v2",
				sessionId: "session-1",
			}),
		).toBe(false);
		expect(
			isInferenceWorkerRequest({
				type: "job",
				protocol: INFERENCE_WORKER_PROTOCOL,
				sessionId: "session-1",
				payload: {},
			}),
		).toBe(false);
		expect(
			isInferenceWorkerResponse({
				type: "error",
				protocol: INFERENCE_WORKER_PROTOCOL,
				sessionId: "session-1",
				diagnostic: { code: "unknown", stage: "runtime" },
			}),
		).toBe(false);
	});
});
