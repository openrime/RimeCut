// Worker-only runtime setup shared by the Web and native-host entries.
// Keep host engine construction out of this module.
const originalFetch = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
	if (typeof input === "string" && input.startsWith("/")) {
		return originalFetch(new URL(input, globalThis.location.origin), init);
	}
	return originalFetch(input, init);
}) as typeof fetch;

import {
	setTrackingWasmAccessor,
	setYoloWorkerTrackerProviderFactory,
} from "@rimecut/tracking-contract";
import * as ort from "onnxruntime-web";
import { TRACKING_RUNTIME_ASSETS } from "@/lib/tracking/tracking-assets";
import {
	createYoloWorkerTrackerProvider,
	type YoloWorkerSessionFactory,
	type YoloWorkerInit,
} from "@rimecut/provider-tracking-yolov8n";
import type { InferenceWorkerDescriptor } from "@rimecut/inference-contract";
import { InferenceWorkerRegistry } from "@/lib/inference/worker-registry";
import { InferenceWorkerHost } from "@/lib/inference/worker-host";

const workerGlobal = globalThis as unknown as { ort: typeof ort };
workerGlobal.ort = ort;
ort.env.wasm.wasmPaths = "/ort/";
ort.env.wasm.numThreads = 1;
setTrackingWasmAccessor((featureId) => {
	if (featureId !== "tracking") return null;
	return (async () => {
		// Optional plugin WASM must initialize after Worker URL normalization;
		// a static import would evaluate its generated glue during bootstrap.
		const { default: init, ...wasm } = await import(
			"@rimecut/plugin-tracking/wasm"
		);
		const wasmBinary = await fetch(TRACKING_RUNTIME_ASSETS.wasmAssetUrl);
		await init(await wasmBinary.arrayBuffer());
		return wasm as object;
	})();
});

setYoloWorkerTrackerProviderFactory({
	create() {
		const registry = new InferenceWorkerRegistry();
		const host = new InferenceWorkerHost(registry);
		const sessionFactory: YoloWorkerSessionFactory = <TPayload, TResult>(
			descriptor: InferenceWorkerDescriptor<YoloWorkerInit>,
		) => {
			registry.unregister(descriptor.providerId);
			registry.register(descriptor);
			return host.createSession<YoloWorkerInit, TPayload, TResult>({
				providerId: descriptor.providerId,
				capability: descriptor.capability,
				modelId: descriptor.modelId,
			});
		};
		return createYoloWorkerTrackerProvider({
			assets: TRACKING_RUNTIME_ASSETS,
			sessionFactory,
		});
	},
});
