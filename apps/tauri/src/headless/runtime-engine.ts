import { nativeMediaPath } from "../tauri/native-media-path";
import type { HeadlessEngine } from "@rimecut/api/headless";
import { createWorkerHeadlessEngine } from "@/lib/headless/worker-adapter";
import { featureRegistry } from "@/lib/plugins/registry";
import { listen as tauriListen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { invokeCommand } from "../tauri/commands";
import { createTauriHeadlessEngine } from "./tauri-engine";
import type { TauriEventListen, TauriInvoke } from "./tauri-engine";
import type { RelayRequest } from "./tauri-relay-engine";
import { createRuntimeEngine as createPublicRuntimeEngine } from "../../../web/src/lib/headless/runtime-engine";
import {
	capabilitiesForWebCodec,
	createProviderAwareRuntime,
	createWebCodecRuntime,
} from "./provider-runtime";
import { createPublicExportFallback } from "./public-export-fallback";
import { createTauriExportAudioBridge } from "./native-export-audio";
import { createTauriExportFrameBridge } from "./native-export-frame";
import { createRelayHost } from "./relay-host";
import { invokeNative, invokeNativeBinary } from "../tauri/native-plugin";
import { getCurrentPlatform } from "@/lib/plugins/platform";
import { nativeCompositor } from "../shims/native-compositor";
import { startupTimer } from "@/lib/plugins/startup-timing";

export interface RuntimeEngineLease {
	readonly engine: HeadlessEngine;
	dispose(): void | Promise<void>;
}

// Native compositor/cache resources are process-wide, so competing runtimes
// must share the same Session ownership guard.
let runtimeOwner: string | null = null;
const activeRuntimeLeases = new Map<string, string>();
const runtimeReservations = new Set<string>();

const WORKER_MEDIA_SOURCE_COMMANDS = new Set([
	"media_source_size",
	"media_read_range",
	"media_read_ranges",
	"android_media_source_size",
	"android_read_media_range",
]);

const WORKER_MEDIA_SOURCE_BINARY_COMMANDS = new Set([
	"media_read_range",
	"media_read_ranges",
	"android_read_media_range",
]);

async function invokeWorkerMediaSource(command: string, payload: unknown) {
	if (!WORKER_MEDIA_SOURCE_COMMANDS.has(command)) {
		throw new Error(`Worker media source command denied: ${command}`);
	}
	const result = await invokeCommand(
		command,
		payload as Record<string, unknown>,
	);
	if (
		WORKER_MEDIA_SOURCE_BINARY_COMMANDS.has(command) &&
		Array.isArray(result)
	) {
		return Uint8Array.from(result).buffer;
	}
	return result;
}

export async function createRuntimeEngine(): Promise<RuntimeEngineLease> {
	const binaryHost = {
		platform: getCurrentPlatform(),
		invokeBinary: async (
			pluginId: string,
			command: string,
			payload: Uint8Array,
		) => {
			if (pluginId === "host-preview" && command === "release-textures") {
				const value = JSON.parse(new TextDecoder().decode(payload));
				if (
					!Array.isArray(value.textureIds) ||
					!value.textureIds.every((id: unknown) => typeof id === "string")
				)
					throw new Error("invalid native texture release request");
				await Promise.all(
					value.textureIds.map((id: string) =>
						invokeCommand("gpu_release_texture", { id }),
					),
				);
				return new Uint8Array();
			}
			if (pluginId === "host-preview" && command === "read-texture-rgba") {
				const args = JSON.parse(new TextDecoder().decode(payload));
				const bytes = await invokeCommand<ArrayBuffer>(
					"gpu_read_texture_rgba",
					args,
				);
				return new Uint8Array(bytes);
			}
			return invokeNativeBinary(pluginId, command, payload);
		},
	};
	const createPublicRuntime = () =>
		createPublicRuntimeEngine({
			...binaryHost,
			invoke: (pluginId, command, payload) =>
				pluginId === "host-media-source"
					? invokeWorkerMediaSource(command, payload)
					: Promise.reject(
							new Error(`Worker plugin invocation denied: ${pluginId}`),
						),
		});
	const useWebCodecRuntime =
		featureRegistry.getCodecBackendRouter().getSnapshot().decode.selected ===
		"web";
	const worker = new Worker(
		new URL("./tauri-headless.worker.ts", import.meta.url),
		{
			type: "module",
			name: "rimecut-tauri-headless",
		},
	);
	const channel = new MessageChannel();
	let closing = false;
	let disposal: Promise<void> | null = null;
	const inFlight = new Set<Promise<void>>();
	const invoke: TauriInvoke = (command, args) => invokeCommand(command, args);
	const listen: TauriEventListen = async <T>(
		event: string,
		handler: (payload: T) => void,
	) => {
		const unlisten = await tauriListen<T>(
			event,
			(message) => handler(message.payload),
			event.startsWith("rimecut:headless:worker-provider:") ||
				event.startsWith("rimecut:headless:worker-open:") ||
				event.startsWith("rimecut:headless:export-audio:") ||
				event.startsWith("rimecut:headless:export-frame:")
				? { target: { kind: "Webview", label: getCurrentWebview().label } }
				: undefined,
		);
		return unlisten;
	};
	try {
		const nativeEngine = await startupTimer.measure(
			"tauri-runtime.native-engine",
			() =>
				createTauriHeadlessEngine({
					invoke,
					listen,
					// The host advertises `host.render.native-surface/v1` whenever the
					// native codec plugin loads, but no overlay surface is ever created
					// (`RenderState.overlay` stays `None`) and nothing presents through
					// it. A session that adopts that surface kind can never paint a
					// preview frame, so keep the worker offscreen-canvas surface for
					// every decode backend.
					capabilityFilter: capabilitiesForWebCodec,
					publicExportFallback: createPublicExportFallback(createPublicRuntime),
					exportAudioBridge: createTauriExportAudioBridge({
						invokeRaw: invokeCommand,
						listen,
					}),
					exportFrameBridge: createTauriExportFrameBridge({
						invokeRaw: invokeCommand,
						listen,
						nativeCompositor,
					}),
				}),
		);
		const host = createRelayHost(
			nativeEngine,
			(message) => channel.port1.postMessage(message),
			{
				invoke,
				listen,
				// Worker-authored bitmap textures cross as a raw binary body;
				// their bytes never enter JSON render payloads.
				uploadTexture: async ({ textureId, width, height, rgba }) => {
					// Same contract as the compositor: the host GPU session must
					// be published before any texture lands in it, and the Web
					// decode backend never initialises one on its own.
					await nativeCompositor.ensureGpuReady();
					await invokeCommand<void>("gpu_upload_texture_bin", rgba, {
						headers: {
							"x-texture-id": textureId,
							"x-width": String(width),
							"x-height": String(height),
						},
					});
				},
				releaseTexture: (textureId) =>
					invokeCommand<void>("gpu_release_texture", { id: textureId }),
				hostProviderCompletion(request, error) {
					if (error && request.operation === "acquire") {
						runtimeReservations.delete(request.leaseId);
						if (
							runtimeOwner === request.sessionId &&
							runtimeReservations.size === 0 &&
							activeRuntimeLeases.size === 0
						)
							runtimeOwner = null;
					}
				},
				async hostProviderLifecycle(request) {
					const capability = request.descriptor.capability;
					if (
						capability !== "runtime.media.codec/v1" &&
						capability !== "runtime.gpu.device/v1"
					)
						return false;
					if (
						request.operation === "acquire" &&
						runtimeOwner !== null &&
						runtimeOwner !== request.sessionId
					)
						throw new Error("native runtime belongs to another session");
					if (
						request.operation === "acquire" &&
						nativeCompositor.isExportActive()
					)
						throw new Error(
							"cannot switch runtime providers while an export owns the GPU session",
						);
					if (request.operation === "acquire") {
						runtimeOwner = request.sessionId;
						runtimeReservations.add(request.leaseId);
					}
					if (request.operation === "dispose")
						runtimeReservations.delete(request.leaseId);
					const router = featureRegistry.getCodecBackendRouter();
					const backend =
						router.findByProviderId(request.descriptor.providerId) ??
						router.get(
							request.descriptor.compatibility?.gpuBinding === "native"
								? "native"
								: "web",
						);
					const context = { operation: "decode" as const, epoch: 0 };
					if (request.operation === "activate") {
						if (runtimeOwner !== null && runtimeOwner !== request.sessionId)
							throw new Error("native runtime belongs to another session");
						activeRuntimeLeases.set(capability, request.leaseId);
						if (capability === "runtime.media.codec/v1") {
							if (!backend)
								throw new Error("requested codec backend is not registered");
							await backend.activate?.(context);
						}
						runtimeOwner = request.sessionId;
					}
					if (activeRuntimeLeases.get(capability) === request.leaseId) {
						if (
							request.operation === "drain" &&
							capability === "runtime.media.codec/v1"
						) {
							if (backend?.binding === "native") {
								await nativeCompositor.drainPreviewSession(
									backend.services?.videoCache ?? null,
								);
							} else {
								await backend?.services?.videoCache?.releaseAll?.({
									suspend: true,
								});
							}
						}
						if (
							request.operation === "deactivate" ||
							request.operation === "dispose"
						) {
							if (capability === "runtime.media.codec/v1")
								await backend?.deactivate?.(context);
							activeRuntimeLeases.delete(capability);
						}
					}
					if (
						request.operation === "dispose" &&
						activeRuntimeLeases.size === 0 &&
						runtimeReservations.size === 0 &&
						runtimeOwner === request.sessionId
					)
						runtimeOwner = null;
					return false; // The Worker completes its own resource lifecycle before acknowledgement.
				},
				isClosing: () => closing,
			},
		);
		channel.port1.onmessage = (event: MessageEvent<RelayRequest>) => {
			const run = host.dispatch(event.data);
			inFlight.add(run);
			void run
				.finally(() => inFlight.delete(run))
				.catch((error) => {
					console.error("[headless-relay] response delivery failed", error);
				});
		};
		const nativeCodecPlugins: Record<string, string> = {};
		for (const backend of featureRegistry.getCodecBackendRouter().list()) {
			if (
				backend.binding === "native" &&
				backend.providerId &&
				backend.nativePluginId
			) {
				nativeCodecPlugins[backend.providerId] = backend.nativePluginId;
			}
		}
		channel.port1.start();
		worker.postMessage(
			{
				kind: "tauri-headless-relay",
				capabilities: nativeEngine.listCapabilities(),
				platform: getCurrentPlatform(),
				nativeCodecPlugins,
				port: channel.port2,
			},
			[channel.port2],
		);
		const engine = await startupTimer.measure(
			"tauri-runtime.worker-handshake",
			() =>
				createWorkerHeadlessEngine(worker, {
					// The worker cannot reach __TAURI_INTERNALS__; bridge its native
					// plugin invocations through this main-thread executor.
					nativeInvoke: async (pluginId, command, payload) => {
						if (pluginId === "host-media-source") {
							return invokeWorkerMediaSource(command, payload);
						}
						const targetPluginId =
							featureRegistry.getCodecBackendRouter().findByProviderId(pluginId)
								?.nativePluginId ?? pluginId;
						if (
							command === "media_open" &&
							typeof payload === "object" &&
							payload !== null &&
							"path" in payload &&
							typeof payload.path === "string"
						) {
							if (payload.path.startsWith("content://")) {
								return invokeNative(
									targetPluginId,
									"media_open",
									payload as Readonly<Record<string, unknown>>,
								);
							}
							const path = nativeMediaPath(payload.path);
							await invokeCommand("media_allow_path", { path });
							return invokeNative(targetPluginId, "media_open", {
								...(payload as Readonly<Record<string, unknown>>),
								path,
							});
						}
						return invokeNative(
							targetPluginId,
							command,
							payload as Readonly<Record<string, unknown>> | undefined,
						);
					},
					// Providers with a native solver (Adaptive panorama) use the binary
					// ABI; the worker cannot reach __TAURI_INTERNALS__ itself.
					nativeInvokeBinary: binaryHost.invokeBinary,
				}),
		);
		const baseRuntime = {
			engine,
			dispose() {
				if (disposal) return disposal;
				closing = true;
				disposal = (async () => {
					let cleanupError: unknown;
					try {
						await host.dispose();
					} catch (error) {
						cleanupError = error;
					}
					await Promise.allSettled([...inFlight]);
					try {
						await new Promise<void>((resolve, reject) => {
							const timer = setTimeout(() => {
								worker.removeEventListener("message", stopped);
								reject(new Error("native Worker shutdown timed out"));
							}, 5_000);
							const stopped = (event: MessageEvent) => {
								if (event.data?.kind !== "tauri-headless-stopped") return;
								clearTimeout(timer);
								worker.removeEventListener("message", stopped);
								resolve();
							};
							worker.addEventListener("message", stopped);
							worker.postMessage({ kind: "tauri-headless-shutdown" });
						});
					} finally {
						channel.port1.close();
						worker.terminate();
					}
					if (cleanupError) throw cleanupError;
				})();
				return disposal;
			},
		};
		return createProviderAwareRuntime(
			useWebCodecRuntime ? createWebCodecRuntime(baseRuntime) : baseRuntime,
			createPublicRuntime,
		);
	} catch (error) {
		channel.port1.close();
		worker.terminate();
		throw error;
	}
}
