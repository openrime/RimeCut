declare const self: Pick<
	Worker,
	"postMessage" | "onmessage" | "addEventListener"
>;

import type { RimeCutPlatform } from "@rimecut/api";
import "./worker-runtime-setup";
import { startupTimer } from "@/lib/plugins/startup-timing";
import { createWorkerExportAudioFactory } from "./worker-export-audio";
// Static: a separate dynamic chunk for the panorama loader made Rollup emit a
// chunk-level cycle with this entry, which WebKit evaluates in the wrong order
// (wasm exports undefined at module init). The loader is needed unconditionally.
import { loadWorkerPanoramaProviders } from "./worker-panorama-provider";
const modulesPromise = Promise.all([
	import("./worker-adapter"),
	import("./worker-host-engine"),
	import("./worker-gyro-provider"),
]);

let binaryHostPlatform: RimeCutPlatform | undefined;
let handlerReady: Promise<void> | null = null;
let runtimeHandler: ((event: MessageEvent) => void) | null = null;
self.onmessage = async (event) => {
	if (event.data.kind === "native-binary-host" && !handlerReady) {
		binaryHostPlatform = event.data.platform;
		return;
	}
	if (event.data.kind === "export-audio-response") return;
	if (!handlerReady) {
		handlerReady = (async () => {
			const [
				{ createHeadlessWorkerHandler },
				{ createWorkerHostEngine },
				{ loadWorkerGyroProviders },
			] = await startupTimer.measure(
				"web-worker.dynamic-imports",
				() => modulesPromise,
			);
			const [gyroProviderModule, panoramaProviderModule, engine] =
				await Promise.all([
					startupTimer.measure(
						"web-worker.gyro-providers",
						loadWorkerGyroProviders,
					),
					startupTimer.measure("web-worker.panorama-providers", () =>
						loadWorkerPanoramaProviders({
							reportTelemetry: (telemetry) =>
								self.postMessage({
									kind: "panorama-runtime-telemetry",
									telemetry,
								}),
							nativeBinarySupported: binaryHostPlatform !== undefined,
							platform: binaryHostPlatform,
						}),
					),
					startupTimer.measure("web-worker.host-engine", () =>
						createWorkerHostEngine({
							createExportAudio: createWorkerExportAudioFactory(self),
						}),
					),
				]);
			createHeadlessWorkerHandler(self, engine, {
				gyroProviderModule,
				panoramaProviderModule,
				enableNativeCodecBridge: true,
			});
			// Provider runtimes start only after the handler installed the native
			// bridge executor their probes use.
			await startupTimer.measure("web-worker.panorama-runtimes", () =>
				panoramaProviderModule.initializeRuntimes(),
			);
			runtimeHandler = self.onmessage;
		})();
	}
	try {
		await handlerReady;
		runtimeHandler?.(event);
	} catch (error) {
		self.postMessage({
			kind: "response",
			id: event.data.id,
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		});
	}
};
