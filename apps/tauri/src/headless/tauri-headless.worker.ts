import { createRuntimeProviderFactories } from "./runtime-providers";
import { createWorkerProviderHost } from "./worker-provider-host";
import { createWorkerTrackingProviderFactories } from "../../../web/src/lib/headless/worker-tracking-providers";
declare const self: Pick<
	Worker,
	"postMessage" | "onmessage" | "addEventListener"
>;

import type { RimeCutPlatform } from "@rimecut/api";
import { startupTimer } from "@/lib/plugins/startup-timing";
import type { CapabilityDescriptor } from "@rimecut/api/headless";
import "../../../web/src/lib/headless/worker-runtime-setup";
import {
	createTauriRelayEngine,
	type RelayRequest,
	type TauriRelayEngine,
} from "./tauri-relay-engine";
import {
	createPortableTextureUploader,
	createPortableUploadReporter,
	materializePortablePreparedFrame,
} from "../../../web/src/lib/headless/portable-frame";
// Static: a separate dynamic chunk for the panorama loader made Rollup emit a
// chunk-level cycle with this entry, which WebKit evaluates in the wrong order
// (wasm exports undefined at module init). The loader is needed unconditionally.
import { loadWorkerPanoramaProviders } from "../../../web/src/lib/headless/worker-panorama-provider";

type InitMessage = {
	readonly kind: "tauri-headless-relay";
	readonly port: MessagePort;
	readonly capabilities: readonly CapabilityDescriptor[];
	/** Host platform; forwarded so providers gate on the real target. */
	readonly platform?: RimeCutPlatform;
	/** Maps registered native codec provider IDs to their native plugin IDs. */
	readonly nativeCodecPlugins?: Readonly<Record<string, string>>;
};
let initialization: Promise<void> | null = null;
let handler: ((event: MessageEvent) => void) | null = null;
let relay: TauriRelayEngine | null = null;
let cleanup: (() => Promise<void>) | null = null;
let closed = false;

const dispatch = async (
	event: MessageEvent<
		InitMessage | RelayRequest | { kind: "tauri-headless-shutdown" }
	>,
) => {
	const data = event.data;
	// Only the relay bootstrap message starts initialization. Everything else
	// with a `kind` (native-invoke-response and future control messages) is a
	// handler message: swallowing it here would leave every worker→main binary
	// invoke pending until its timeout.
	if (
		"kind" in data &&
		data.kind !== "tauri-headless-relay" &&
		data.kind !== "tauri-headless-shutdown"
	) {
		try {
			if (!initialization) throw new Error("Tauri Worker is not initialized");
			await initialization;
			if (!handler) throw new Error("Tauri Worker handler was not installed");
			handler(event);
		} catch (error) {
			self.postMessage({
				kind: "response",
				id: (data as { id?: number }).id,
				ok: false,
				error: {
					code: "host-init-failed",
					message: error instanceof Error ? error.message : String(error),
				},
			});
		}
		return;
	}
	if ("kind" in data) {
		if (data.kind === "tauri-headless-shutdown") {
			closed = true;
			try {
				await initialization;
			} catch {
				/* Initialization failure is returned to each request below. */
			}
			await cleanup?.();
			cleanup = null;
			relay?.close();
			self.postMessage({ kind: "tauri-headless-stopped" });
			return;
		}
		if (initialization || closed) return;
		initialization = (async () => {
			// Delay the renderer graph until worker-runtime-setup has normalized
			// Worker fetch URLs and initialized tracking/WASM host accessors.
			const [{ createHeadlessWorkerHandler }, { loadWorkerGyroProviders }] =
				await startupTimer.measure("tauri-worker.dynamic-imports", () =>
					Promise.all([
						startupTimer.measure(
							"tauri-worker.import-adapter",
							() => import("../../../web/src/lib/headless/worker-adapter"),
						),
						startupTimer.measure(
							"tauri-worker.import-gyro-loader",
							() =>
								import("../../../web/src/lib/headless/worker-gyro-provider"),
						),
					]),
				);
			const providerHost = createWorkerProviderHost(
				[
					...createWorkerTrackingProviderFactories(),
					...createRuntimeProviderFactories(
						data.platform ?? "web",
						data.capabilities,
						data.nativeCodecPlugins,
					),
				],
				data.platform ?? "web",
			);
			const relayEngine = createTauriRelayEngine(data.port, data.capabilities, {
				providerHost,
			});
			relay = relayEngine;
			// The Tauri host owns the native binary ABI; providers that ship a
			// native solver reach it through the worker→main invoke bridge.
			const [gyroProviderModule, panoramaProviderModule] = await Promise.all([
				startupTimer.measure(
					"tauri-worker.gyro-providers",
					loadWorkerGyroProviders,
				),
				startupTimer.measure("tauri-worker.panorama-providers", () =>
					loadWorkerPanoramaProviders({
						reportTelemetry: (telemetry) =>
							self.postMessage({
								kind: "panorama-runtime-telemetry",
								telemetry,
							}),
						nativeBinarySupported: true,
						...(data.platform ? { platform: data.platform } : {}),
					}),
				),
			]);
			// Host-only bitmaps (gauges, stickers, nested snapshots, pixel
			// masks) cross to the shell GPU store as binary uploads; the render
			// payload only carries the resulting native texture id.
			const uploader = createPortableTextureUploader({
				upload: (scope, textureId, width, height, rgba) =>
					relayEngine.uploadPortableTexture({
						scope,
						textureId,
						width,
						height,
						rgba,
					}),
				release: (textureId) => relayEngine.releasePortableTexture(textureId),
			});
			const report = createPortableUploadReporter();
			cleanup = createHeadlessWorkerHandler(self, relayEngine, {
				gyroProviderModule,
				panoramaProviderModule,
				// The worker posts native-invoke-request; the main thread owns
				// __TAURI_INTERNALS__ and answers through the bridge executor.
				enableNativeCodecBridge: true,
				disposePortableFrame: (sessionId) =>
					uploader.disposeScope?.(sessionId) ?? Promise.resolve(),
				preparePortableFrame: (frame, textures, { sessionId }) =>
					materializePortablePreparedFrame(frame, textures, {
						uploader,
						namespace: sessionId,
						report,
					}),
			});
			// Provider runtimes start only after the handler installed the
			// native bridge executor their probes use.
			await startupTimer.measure("tauri-worker.panorama-runtimes", () =>
				panoramaProviderModule.initializeRuntimes(),
			);
			handler = self.onmessage;
			self.onmessage = dispatch;
		})();
		// Every queued request below observes the same initialization error.
		void initialization.catch(() => undefined);
		return;
	}
	try {
		if (closed || !initialization)
			throw new Error("Tauri Worker is not initialized or has closed");
		await initialization;
		if (!handler) throw new Error("Tauri Worker handler was not installed");
		handler(event);
	} catch (error) {
		self.postMessage({
			kind: "response",
			id: data.id,
			ok: false,
			error: {
				code: "host-init-failed",
				message: error instanceof Error ? error.message : String(error),
			},
		});
	}
};

self.onmessage = dispatch;
