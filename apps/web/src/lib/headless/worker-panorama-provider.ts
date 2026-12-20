/**
 * Worker-side panorama provider set for `compute.panorama.stitch/v1`.
 *
 * The Worker realm has no capability registry: it loads the same ordered
 * candidate set as the main thread, but only candidates that declare a
 * Worker-safe entry (`loadWorker`). A provider without a `renderPlacement`
 * that includes `worker`, or whose runtime cannot start in this realm, simply
 * does not appear here — the main thread's routing never places a scene in the
 * Worker when the serving provider is missing.
 */
import type {
	CompositorService,
	PluginAssetService,
	RimeCutFeatureModule,
	RimeCutPlatform,
} from "@rimecut/api";
import type {
	PanoramaRuntimeInitContext,
	PanoramaRuntimeTelemetry,
	PanoramaShaderRegistration,
	PanoramaStitchProvider,
	PanoramaStitchRuntime,
} from "@rimecut/panorama-contract";
import {
	directPanoramaStitchProvider,
	initializePanoramaCameraGeometry,
} from "@rimecut/provider-panorama-direct";
import { PANORAMA_OUTPUT_CAMERA_CONTRACT } from "@rimecut/panorama-contract";
import { PLUGIN_CANDIDATES } from "rimecut-plugin-candidates";
import type { PluginCandidate } from "@/lib/plugins/loader";
import { getCurrentPlatform } from "@/lib/plugins/platform";
import { getWorkerNativeBinaryInvoke } from "./worker-native-binary";

const PANORAMA_CAPABILITY = "compute.panorama.stitch/v1";

export interface WorkerPanoramaModeEntry {
	readonly provider: PanoramaStitchProvider;
	readonly runtime: PanoramaStitchRuntime | null;
}

export interface WorkerPanoramaProviders {
	/** Stitch mode → the provider (and runtime) that serves it in this realm. */
	readonly modes: ReadonlyMap<string, WorkerPanoramaModeEntry>;
	readonly providers: readonly PanoramaStitchProvider[];
	/** Every shader the Worker compositor must preload. */
	readonly shaders: readonly PanoramaShaderRegistration[];
	/**
	 * Start provider runtimes. MUST run after the Worker native bridge is
	 * installed: a provider's probe/invoke needs the executor that
	 * `createHeadlessWorkerHandler` installs. Modes appear here.
	 */
	initializeRuntimes(): Promise<void>;
	/**
	 * Drop every provider runtime's session state and named GPU resources.
	 * MUST run when the Worker compositor that owned those resources is
	 * replaced or disposed (codec switch, surface re-attach): the new store
	 * starts empty, so a runtime that still believes its band atlas exists
	 * would emit passes referencing resources the host no longer has.
	 */
	resetRuntimes(): Promise<void>;
	dispose(): Promise<void>;
}

function createAssets(candidate: PluginCandidate): PluginAssetService {
	return {
		resolve(relativePath) {
			if (!candidate.resolveAsset) {
				throw new Error(
					`Worker provider ${candidate.manifest.id} does not declare an asset resolver`,
				);
			}
			return candidate.resolveAsset(relativePath);
		},
		async read(relativePath) {
			const response = await fetch(this.resolve(relativePath));
			if (!response.ok) {
				throw new Error(
					`Failed to read Worker provider asset "${relativePath}": ${response.status}`,
				);
			}
			return response.arrayBuffer();
		},
	};
}

function runtimeInitContext({
	nativeBinarySupported,
	platform,
	compositor,
	reportTelemetry,
}: {
	nativeBinarySupported: boolean;
	platform: RimeCutPlatform;
	compositor: CompositorService;
	reportTelemetry?: (telemetry: PanoramaRuntimeTelemetry) => void;
}): PanoramaRuntimeInitContext {
	// Resolved per call: the executor is installed by the handler, after the
	// providers are loaded. A host without a binary bridge must not hand
	// providers a function that always rejects — they gate on its presence.
	const invokeNativeBinary = nativeBinarySupported
		? (pluginId: string, command: string, payload: Uint8Array) => {
				const invoke = getWorkerNativeBinaryInvoke();
				if (!invoke) {
					return Promise.reject(
						new Error("native binary bridge is not installed on this host"),
					);
				}
				return invoke(pluginId, command, payload);
			}
		: undefined;
	const gpuCompositor = compositor as CompositorService &
		Pick<PanoramaRuntimeInitContext, "getProgramWebGpuInterop">;
	return {
		platform,
		nativeCompositor: compositor.nativeGpu === true,
		resetProgramResources: (namespace, surfaceId) =>
			Promise.resolve(compositor.resetProgramResources?.(namespace, surfaceId)),
		...(gpuCompositor.getProgramWebGpuInterop
			? {
					getProgramWebGpuInterop: () =>
						gpuCompositor.getProgramWebGpuInterop?.(),
					loadWebGpuInferenceRuntime: async () => {
						const ort = await import("onnxruntime-web/webgpu");
						ort.env.wasm.wasmPaths = "/ort/";
						ort.env.wasm.numThreads = 1;
						return ort;
					},
				}
			: {}),
		...(reportTelemetry ? { reportTelemetry } : {}),
		...(invokeNativeBinary ? { invokeNativeBinary } : {}),
	};
}

function modesForProvider(
	provider: PanoramaStitchProvider,
	runtime: PanoramaStitchRuntime | null,
): readonly string[] {
	if (typeof provider.initRuntime !== "function") return provider.stitchModes;
	if (!runtime) return [];
	return provider.stitchModes.filter((mode) =>
		runtime.stitchModes.includes(mode),
	);
}

/**
 * Load the Worker-safe panorama providers. Falls back to the statically
 * bundled Public Direct provider when the candidate set is disabled or no
 * candidate declares a Worker entry, so panorama preview keeps working with
 * plugins turned off.
 */
export async function loadWorkerPanoramaProviders({
	candidates = PLUGIN_CANDIDATES,
	nativeBinarySupported = false,
	platform = getCurrentPlatform(),
	reportTelemetry,
}: {
	candidates?: readonly PluginCandidate[];
	/** Host declares the worker→main binary plugin bridge (Tauri only). */
	nativeBinarySupported?: boolean;
	/** Host platform; the relay bootstrap forwards it from the main thread. */
	platform?: RimeCutPlatform;
	/** Relay provider runtime data to the main-thread diagnostics store. */
	reportTelemetry?: (telemetry: PanoramaRuntimeTelemetry) => void;
} = {}): Promise<WorkerPanoramaProviders> {
	const modules: RimeCutFeatureModule[] = [];
	const providers: PanoramaStitchProvider[] = [];
	const seen = new Set<string>();
	const eligibleCandidates = candidates.filter(
		(candidate) =>
			Boolean(candidate.loadWorker) &&
			(candidate.manifest.provides ?? []).some(
				({ capability }) => capability === PANORAMA_CAPABILITY,
			),
	);
	const loadedCandidates = await Promise.all(
		eligibleCandidates.map(async (candidate) => {
			const loadWorker = candidate.loadWorker;
			if (!loadWorker) return null;
			let featureModule: RimeCutFeatureModule | undefined;
			try {
				featureModule = await loadWorker();
				await featureModule.initWorker?.({ assets: createAssets(candidate) });
				return { candidate, featureModule };
			} catch (error) {
				if (featureModule) {
					try {
						await featureModule.dispose?.();
					} catch {
						// Preserve the load failure; this candidate was never selected.
					}
				}
				console.warn(
					`[panorama] Worker provider "${candidate.manifest.id}" unavailable:`,
					error,
				);
				return null;
			}
		}),
	);
	for (const entry of loadedCandidates) {
		if (!entry) continue;
		const { featureModule } = entry;
		const moduleProviders = (featureModule.getProviders?.() ?? [])
			.filter((item) => item.capability === PANORAMA_CAPABILITY)
			.map((item) => item.implementation as PanoramaStitchProvider);
		for (const provider of moduleProviders) {
			if (provider.outputCameraContract !== PANORAMA_OUTPUT_CAMERA_CONTRACT) {
				console.warn(
					`[panorama] Worker provider "${provider.id}" rejected: incompatible output-camera contract`,
				);
				continue;
			}
			if (seen.has(provider.id)) continue;
			seen.add(provider.id);
			providers.push(provider);
		}
		modules.push(featureModule);
	}
	// The stateless base must exist in every build: it is the Worker path's
	// fallback for `direct` and the only provider without a runtime. A build
	// that stages its own candidate list (Premium) may omit the Public entry,
	// so the base is appended rather than assumed.
	if (
		!providers.some(
			(provider) => provider.id === directPanoramaStitchProvider.id,
		)
	) {
		await initializePanoramaCameraGeometry();
		providers.push(directPanoramaStitchProvider);
	}

	const modes = new Map<string, WorkerPanoramaModeEntry>();
	const runtimes: PanoramaStitchRuntime[] = [];
	const shaders: PanoramaShaderRegistration[] = [];
	const shaderIds = new Set<string>();
	for (const provider of providers) {
		for (const shader of provider.registerShaders()) {
			if (shaderIds.has(shader.id)) continue;
			shaderIds.add(shader.id);
			shaders.push(shader);
		}
	}
	let runtimeInitialization: Promise<void> | null = null;
	const initializeRuntimes = (): Promise<void> => {
		runtimeInitialization ??= (async () => {
			// WKWebView cannot evaluate the renderer graph at Worker module
			// scope; the compositor host is resolved when runtimes actually
			// start (same rule as `refreshCompositorHost`).
			const { compositorHost } = await import(
				"@/services/renderer/compositor/compositor-host"
			);
			const runtimeContext = runtimeInitContext({
				nativeBinarySupported,
				platform,
				compositor: compositorHost as unknown as CompositorService,
				reportTelemetry,
			});
			for (const provider of providers) {
				if (provider.renderPlacement?.realms.includes("worker") !== true) {
					continue;
				}
				let runtime: PanoramaStitchRuntime | null = null;
				if (typeof provider.initRuntime === "function") {
					try {
						runtime = (await provider.initRuntime(runtimeContext)) ?? null;
					} catch (error) {
						console.warn(
							`[panorama] Worker runtime initialization failed for "${provider.id}":`,
							error,
						);
					}
				}
				const servable = modesForProvider(provider, runtime);
				if (servable.length === 0) continue;
				if (runtime) runtimes.push(runtime);
				for (const mode of servable) {
					if (modes.has(mode)) {
						console.warn(
							`[panorama] Worker stitch mode "${mode}" already served by "${modes.get(mode)?.provider.id}"; ignoring "${provider.id}"`,
						);
						continue;
					}
					modes.set(mode, { provider, runtime });
				}
			}
		})();
		return runtimeInitialization;
	};
	return {
		modes,
		providers,
		shaders,
		initializeRuntimes,
		async resetRuntimes() {
			for (const runtime of runtimes) {
				if (!runtime.resetInstance && !runtime.reset) continue;
				try {
					await runtime.reset?.();
				} catch (error) {
					console.warn("[panorama] Worker runtime reset failed:", error);
				}
			}
		},
		async dispose() {
			for (const runtime of runtimes) {
				try {
					await runtime.dispose();
				} catch (error) {
					console.warn("[panorama] Worker runtime dispose failed:", error);
				}
			}
			for (const featureModule of modules) {
				try {
					await featureModule.dispose?.();
				} catch (error) {
					console.warn("[panorama] Worker provider dispose failed:", error);
				}
			}
		},
	};
}
