import { describe, expect, test } from "bun:test";
import type {
	CodecBackendActivationContext,
	CodecBackendExtension,
} from "@rimecut/api";
import { createHostRuntimeLeaseController } from "./host-runtime-lease-controller";
import type { WorkerProviderRequest } from "./worker-provider-protocol";

function makeRequest(
	sessionId: string,
	leaseId: string,
	capability: string,
	providerId: string,
	operation: string,
	binding: "web" | "native" = "web",
): WorkerProviderRequest {
	return {
		requestId: `${leaseId}:${operation}`,
		sessionId,
		leaseId,
		operation,
		descriptor: {
			providerId,
			capability,
			capabilityVersion: "v1",
			priority: "fallback",
			platforms: ["windows"],
			compatibility: { gpuBinding: binding },
		},
	};
}

function makeBackend(
	id: string,
	binding: "web" | "native",
	events: string[],
	contexts: CodecBackendActivationContext[],
	options?: { failActivate?: boolean },
): CodecBackendExtension {
	return {
		id,
		providerId: id,
		binding,
		apiVersion: 1,
		capabilities: () => ({
			protocolVersion: 4,
			platform: "windows",
			decode: {
				available: true,
				codecs: ["h264"],
				sourceKinds: ["file"],
				gpuInterop: binding === "native" ? "d3d11" : "none",
				dualTrack: false,
			},
			encode: {
				available: true,
				codecs: ["h264"],
				containers: ["mp4"],
				audioMux: false,
				gpuInput: binding === "native",
			},
		}),
		async activate(context) {
			events.push(`${id}:activate`);
			contexts.push(context);
			if (options?.failActivate) {
				throw new Error("candidate activate failed");
			}
		},
		async deactivate(context) {
			events.push(`${id}:deactivate`);
			contexts.push(context);
		},
	};
}

describe("createHostRuntimeLeaseController", () => {
	test("failed candidate activate preserves active lease ownership and forwards generation/epoch metadata", async () => {
		const events: string[] = [];
		const contexts: CodecBackendActivationContext[] = [];
		let decodeEpoch = 7;
		const webBackend = makeBackend(
			"org.rimecut.web-codec",
			"web",
			events,
			contexts,
		);
		const nativeBackend = makeBackend(
			"org.rimecut.native-windows",
			"native",
			events,
			contexts,
			{ failActivate: true },
		);
		const controller = createHostRuntimeLeaseController({
			isExportActive: () => false,
			getDecodeEpoch: () => decodeEpoch,
			resolveBackend: (request) =>
				request.descriptor.providerId === "org.rimecut.native-windows"
					? nativeBackend
					: webBackend,
			drainNativePreview: async () => {
				events.push("drain-native");
			},
			suspendWebPreview: async () => {
				events.push("suspend-web");
			},
		});

		await controller.handleLifecycle(
			makeRequest(
				"session-1",
				"lease-web",
				"runtime.media.codec/v1",
				"org.rimecut.web-codec",
				"acquire",
				"web",
			),
		);
		await controller.handleLifecycle(
			makeRequest(
				"session-1",
				"lease-web",
				"runtime.media.codec/v1",
				"org.rimecut.web-codec",
				"activate",
				"web",
			),
		);

		decodeEpoch = 8;
		await controller.handleLifecycle(
			makeRequest(
				"session-1",
				"lease-native",
				"runtime.media.codec/v1",
				"org.rimecut.native-windows",
				"acquire",
				"native",
			),
		);
		await expect(
			controller.handleLifecycle(
				makeRequest(
					"session-1",
					"lease-native",
					"runtime.media.codec/v1",
					"org.rimecut.native-windows",
					"activate",
					"native",
				),
			),
		).rejects.toThrow("candidate activate failed");

		// Dispose failed candidate; live web lease MUST remain active and drain/deactivate cleanly.
		await controller.handleLifecycle(
			makeRequest(
				"session-1",
				"lease-native",
				"runtime.media.codec/v1",
				"org.rimecut.native-windows",
				"dispose",
				"native",
			),
		);
		await controller.handleLifecycle(
			makeRequest(
				"session-1",
				"lease-web",
				"runtime.media.codec/v1",
				"org.rimecut.web-codec",
				"drain",
				"web",
			),
		);
		await controller.handleLifecycle(
			makeRequest(
				"session-1",
				"lease-web",
				"runtime.media.codec/v1",
				"org.rimecut.web-codec",
				"deactivate",
				"web",
			),
		);

		expect(events).toEqual([
			"org.rimecut.web-codec:activate",
			"org.rimecut.native-windows:activate",
			"suspend-web",
			"org.rimecut.web-codec:deactivate",
		]);
		expect(contexts[0]).toEqual({
			operation: "decode",
			epoch: 7,
			sessionId: "session-1",
			leaseId: "lease-web",
			leaseGeneration: 1,
		});
		expect(contexts[1]).toEqual({
			operation: "decode",
			epoch: 8,
			sessionId: "session-1",
			leaseId: "lease-native",
			leaseGeneration: 2,
		});
		expect(contexts[2]).toEqual({
			operation: "decode",
			epoch: 8,
			sessionId: "session-1",
			leaseId: "lease-web",
			leaseGeneration: 1,
		});
	});

	test("competing session is rejected until provisional reservations are released", async () => {
		const controller = createHostRuntimeLeaseController({
			isExportActive: () => false,
			getDecodeEpoch: () => 0,
			resolveBackend: () => undefined,
			drainNativePreview: async () => {},
			suspendWebPreview: async () => {},
		});

		await controller.handleLifecycle(
			makeRequest(
				"provisional-open",
				"lease-a",
				"runtime.media.codec/v1",
				"org.rimecut.web-codec",
				"acquire",
				"web",
			),
		);
		await expect(
			controller.handleLifecycle(
				makeRequest(
					"next-session",
					"lease-b",
					"runtime.media.codec/v1",
					"org.rimecut.web-codec",
					"acquire",
					"web",
				),
			),
		).rejects.toThrow("another session");

		await controller.releaseSession("provisional-open");
		await controller.handleLifecycle(
			makeRequest(
				"next-session",
				"lease-b",
				"runtime.media.codec/v1",
				"org.rimecut.web-codec",
				"acquire",
				"web",
			),
		);
	});
});
