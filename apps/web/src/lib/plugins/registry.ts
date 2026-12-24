import type {
	AnyInjectionHandler,
	CapabilityLookup,
	CapabilityProvider,
	CodecBackendExtension,
	CodecBackendPreference,
	CompositorService,
	MediaPipelineService,
	PluginHost,
	PluginHostServices,
	PluginManifest,
	PluginAssetService,
	PluginWasmModule,
	RimeCutFeatureModule,
	StabilizerService,
	TexturePipelineService,
} from "@rimecut/api/plugin";
import {
	CodecBackendFailure,
	CodecBackendRouter,
	nullStabilizerService,
} from "@rimecut/api/plugin";
import { compositorHost } from "@/services/renderer/compositor/compositor-host";
import { setMotionGaugePoseSampler } from "@/services/renderer/motion-gauge";
import {
	getDefaultCodecPreferences,
	type CodecPreferences,
} from "@/lib/codecs/preferences";
import { getCurrentPlatform } from "./platform";
import {
	capabilityRegistry,
	CapabilityMatchError,
	CapabilityRequirementError,
	validateCapabilityProviderMatch,
} from "./capability-registry";
import { injectionDispatcher } from "./dispatcher";
import { buildCapabilityLookup } from "./capability-lookup";
import { usePreferencesStore } from "@/stores/preferences-store";
import { webMediaPipeline } from "./media-pipeline";
import {
	setWebDecodeBackendEpoch,
	webTexturePipeline,
} from "./texture-pipeline";
import {
	setTrackingOnnxFrameNotifier,
	setTrackingWasmAccessor,
	setYoloWorkerTrackerProviderFactory,
} from "@rimecut/tracking-contract";
import {
	createYoloWorkerTrackerProvider,
	type YoloWorkerInit,
	type YoloWorkerSessionFactory,
} from "@rimecut/provider-tracking-yolov8n";
import { InferenceWorkerHost } from "@/lib/inference/worker-host";
import { InferenceWorkerRegistry } from "@/lib/inference/worker-registry";
import type { InferenceWorkerDescriptor } from "@rimecut/inference-contract";
import { onnxSampler } from "@/lib/status-bar/raf-sampler";
import { TRACKING_RUNTIME_ASSETS } from "@/lib/tracking/tracking-assets";

export interface LoadedPluginInfo {
	readonly id: string;
	readonly manifest: PluginManifest;
	readonly source: string;
}

class FeatureRegistry {
	private readonly listeners = new Set<() => void>();
	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};
	private notify(): void {
		for (const listener of this.listeners) listener();
	}
	notifyPluginsChanged = (): void => {
		this.notify();
	};
	private readonly modules = new Map<string, RimeCutFeatureModule>();
	private readonly activationPromises = new Map<string, Promise<boolean>>();
	private readonly manifests = new Map<string, PluginManifest>();
	private readonly sources = new Map<string, string>();
	private readonly wasmProviders = new Map<
		string,
		() => Promise<PluginWasmModule>
	>();
	private host: PluginHost | null = null;
	private texture: TexturePipelineService | null = null;
	private media: MediaPipelineService | null = null;
	private compositor: CompositorService | null = null;
	private stabilizer: StabilizerService = nullStabilizerService;
	private readonly codecBackends = new CodecBackendRouter(
		getDefaultCodecPreferences(getCurrentPlatform()),
	);
	private readonly codecBackendOwners = new Map<
		CodecBackendPreference,
		string
	>();
	/**
	 * Headless provider-lock sink (#16 H1). When set, codec backend
	 * selection projects onto the session's `project.set-provider` locks so
	 * the document, the session provider set and the UI snapshot agree on
	 * one selection authority. Codec and GPU locks are always written as a
	 * pair (gpuBinding compatibility contract).
	 */
	private providerLockSink:
		| ((selection: {
				readonly preference: CodecBackendPreference | null;
		  }) => void | Promise<void>)
		| null = null;
	private createServices(
		resolveAsset: ((relativePath: string) => string) | undefined,
	): PluginHostServices {
		const assets: PluginAssetService = {
			resolve(relativePath) {
				if (!resolveAsset) {
					throw new Error("Plugin does not declare an asset resolver");
				}
				return resolveAsset(relativePath);
			},
			async read(relativePath) {
				const response = await fetch(assets.resolve(relativePath));
				if (!response.ok) {
					throw new Error(
						`Failed to read plugin asset "${relativePath}": ${response.status}`,
					);
				}
				return response.arrayBuffer();
			},
		};
		return {
			platform: getCurrentPlatform(),
			get texture() {
				return featureRegistry.texture ?? webTexturePipeline;
			},
			get media() {
				return featureRegistry.media ?? webMediaPipeline;
			},
			get compositor() {
				return compositorHost as unknown as CompositorService;
			},
			get stabilizer() {
				return featureRegistry.stabilizer;
			},
			get editor() {
				return featureRegistry.requireHost().editor;
			},
			get ui() {
				return featureRegistry.requireHost().ui;
			},
			get host() {
				return featureRegistry.requireHost();
			},
			assets,
			capabilities: buildCapabilityLookup(capabilityRegistry, {
				resolve(capability) {
					return (
						featureRegistry.host?.editor.project.getProviderSelection(
							capability,
						) ?? usePreferencesStore.getState().providerSelections[capability]
					);
				},
			}),
			hasFeature(featureId) {
				return featureRegistry.modules.has(featureId);
			},
		};
	}

	async register(
		feature: RimeCutFeatureModule,
		manifest: PluginManifest,
		source: string,
		resolveAsset?: (relativePath: string) => string,
		options?: {
			readonly availableCapabilities?: ReadonlySet<string>;
			readonly providers?: readonly CapabilityProvider[];
		},
	): Promise<boolean> {
		const pending = this.activationPromises.get(feature.id);
		if (pending) return pending;
		const activation = this.registerOnce(
			feature,
			manifest,
			source,
			resolveAsset,
			options,
		);
		this.activationPromises.set(feature.id, activation);
		try {
			return await activation;
		} finally {
			if (this.activationPromises.get(feature.id) === activation)
				this.activationPromises.delete(feature.id);
		}
	}

	private async registerOnce(
		feature: RimeCutFeatureModule,
		manifest: PluginManifest,
		source: string,
		resolveAsset?: (relativePath: string) => string,
		options?: {
			readonly availableCapabilities?: ReadonlySet<string>;
			readonly providers?: readonly CapabilityProvider[];
		},
	): Promise<boolean> {
		const availableCapabilities = options?.availableCapabilities;
		const missing = (manifest.requiresCapabilities ?? []).filter(
			(capability) =>
				availableCapabilities
					? !availableCapabilities.has(capability)
					: !capabilityRegistry.has(capability),
		);
		if (missing.length > 0) {
			const error = new CapabilityRequirementError(feature.id, source, missing);
			console.error(`[plugins] refusing "${feature.id}":`, error.message);
			return false;
		}
		if (this.modules.has(feature.id)) {
			console.warn(`[plugins] "${feature.id}" already registered, skipping`);
			return false;
		}
		if (feature.id !== manifest.id) {
			console.warn(
				`[plugins] manifest id "${manifest.id}" does not match module id "${feature.id}", skipping`,
			);
			return false;
		}

		let handlers: readonly AnyInjectionHandler[];
		let initializationStarted = false;
		let providers: readonly CapabilityProvider[];
		try {
			providers = options?.providers ?? feature.getProviders?.() ?? [];
			validateCapabilityProviderMatch(feature.id, manifest.provides, providers);
			handlers = feature.getHandlers();
			for (const handler of handlers) {
				if (handler.featureId !== feature.id) {
					throw new Error(
						`handler featureId "${handler.featureId}" does not match module id "${feature.id}"`,
					);
				}
			}
			initializationStarted = true;
			await feature.init?.(this.createServices(resolveAsset));
			providers = feature.getProviders?.() ?? providers;
			validateCapabilityProviderMatch(feature.id, manifest.provides, providers);
			capabilityRegistry.register(
				feature.id,
				manifest.provides,
				providers,
				manifest.requiresCapabilities,
			);
		} catch (error) {
			capabilityRegistry.unregister(feature.id);
			if (initializationStarted) {
				try {
					await feature.dispose?.();
				} catch (disposeError) {
					console.warn(
						`[plugins] rollback dispose failed for "${feature.id}":`,
						disposeError,
					);
				}
			}
			if (error instanceof CapabilityMatchError) {
				console.error(
					`[plugins] capability match failed for "${feature.id}"; refusing to register:`,
					error.message,
				);
			} else {
				console.error(`[plugins] failed to initialize "${feature.id}":`, error);
			}
			return false;
		}

		const codecBackends = providers
			.filter((entry) => entry.capability === "runtime.media.codec/v1")
			.map((entry) => entry.implementation as CodecBackendExtension);
		for (const backend of codecBackends) {
			const ownedBackend: CodecBackendExtension = {
				...backend,
				async deactivate(context) {
					// Decode can still publish host textures while it drains. Close
					// its sessions first, then release the compositor that owned them.
					await backend.deactivate?.(context);
					if (context.operation === "decode") {
						// Only the provider being swapped out owns a session. The Web
						// backend contributes no compositor, so releasing "whatever is
						// installed" retired a live native GPU session the selection
						// was about to reinstall.
						const owner = backend.services?.compositor;
						if (owner !== undefined) {
							await compositorHost.releaseSessionResources(owner);
						}
					}
				},
			};
			if (!this.codecBackends.register(ownedBackend)) {
				console.warn(
					`[plugins] duplicate or incompatible codec backend "${backend.id}", skipping`,
				);
				continue;
			}
			this.codecBackendOwners.set(backend.id, feature.id);
		}

		for (const handler of handlers) injectionDispatcher.register(handler);
		this.modules.set(feature.id, feature);
		this.manifests.set(feature.id, manifest);
		this.sources.set(feature.id, source);
		this.rebuildProviders();
		console.debug(`[plugins] registered feature module: ${feature.id}`);
		this.notify();
		return true;
	}

	setHost(host: PluginHost): void {
		this.host = host;
	}

	get(id: string): RimeCutFeatureModule | undefined {
		return this.modules.get(id);
	}

	getCodecBackendRouter(): CodecBackendRouter {
		return this.codecBackends;
	}

	async initializeCodecBackends(
		preferences: CodecPreferences,
	): Promise<boolean> {
		// A saved preference can come from a build with a different plugin set.
		const initialize = async (
			operation: "decode" | "encode",
			preference: CodecBackendPreference,
		): Promise<boolean> => {
			const router = this.codecBackends;
			const select = (backend: CodecBackendPreference) =>
				operation === "decode"
					? router.selectDecode(backend)
					: router.selectEncode(backend);
			if (!router.get(preference)) preference = "web";
			if (await select(preference)) return true;
			if (preference === "web") return false;
			const state = router.getSnapshot()[operation];
			console.warn(
				`[plugins] ${operation} startup failed; selecting Web backend`,
				state.terminalError,
			);
			// Activation may allocate resources before failing. The router has
			// no selected backend to drain on the next selection in this case.
			try {
				await router.get(preference)?.deactivate?.({
					operation,
					epoch: state.epoch,
				});
			} catch (error) {
				console.error("[plugins] failed to release startup backend", error);
				return false;
			}
			return select("web");
		};
		const decode = await initialize("decode", preferences.decode);
		const encode = await initialize("encode", preferences.encode);
		this.rebuildProviders();
		await this.projectCodecSelectionToLocks();
		return decode && encode;
	}

	/** Project a committed Session selection, including host-driven fallback. */
	async confirmSessionCodecProvider(
		providerId: string,
		isCurrent: () => boolean,
	): Promise<void> {
		for (const feature of this.modules.values()) {
			const provider = feature
				.getProviders?.()
				.find(
					(entry) =>
						entry.capability === "runtime.media.codec/v1" &&
						entry.providerId === providerId,
				);
			if (!provider) continue;
			const backend = provider.implementation as CodecBackendExtension;
			const capabilities = await backend.capabilities();
			if (isCurrent()) {
				const currentDecode = this.codecBackends.getSnapshot().decode;
				if (
					currentDecode.selected !== backend.id ||
					currentDecode.configured !== backend.id ||
					currentDecode.terminalError !== null
				) {
					this.codecBackends.confirmDecodeSelection(backend.id, capabilities);
					this.rebuildProviders();
				}
			}
			return;
		}
		throw new Error(
			"Session codec provider is not registered in the host registry",
		);
	}

	async selectCodecBackend(
		operation: "decode" | "encode",
		preference: CodecBackendPreference,
	): Promise<boolean> {
		if (operation === "decode" && this.providerLockSink) {
			const router = this.codecBackends;
			const current = router.getSnapshot().decode;
			const previousSelected = current.selected;
			const isSwitch =
				previousSelected !== null && previousSelected !== preference;
			const previous = isSwitch ? router.get(previousSelected) : undefined;
			let transitionEpoch: number | undefined;
			try {
				const candidate = router.get(preference);
				if (!candidate) {
					throw new CodecBackendFailure({
						code: "plugin-not-loaded",
						recoverable: false,
						platformDetail: `Codec backend "${preference}" is not registered`,
					});
				}
				const capabilities = await candidate.capabilities();
				if (!capabilities.decode.available) {
					throw new CodecBackendFailure({
						code: "native-media-unavailable",
						recoverable: false,
						platformDetail: `${preference} decode is unavailable`,
					});
				}
				if (isSwitch) {
					transitionEpoch = router.beginDecodeTransition(preference);
					try {
						await previous?.deactivate?.({
							operation: "decode",
							epoch: transitionEpoch,
						});
					} catch (error) {
						if (router.isDecodeEpochCurrent(transitionEpoch)) {
							router.reportDecodeSelectionFailure(preference, error);
							this.rebuildProviders();
						}
						return false;
					}
					if (!router.isDecodeEpochCurrent(transitionEpoch)) {
						return false;
					}
					this.rebuildProviders();
				}
				await this.providerLockSink({ preference });
				if (
					transitionEpoch !== undefined &&
					!router.isDecodeEpochCurrent(transitionEpoch)
				) {
					return false;
				}
				const shouldActivate =
					previousSelected !== preference || current.terminalError !== null;
				if (shouldActivate) {
					const activationEpoch =
						transitionEpoch ?? router.getSnapshot().decode.epoch;
					await candidate.activate?.({
						operation: "decode",
						epoch: activationEpoch,
					});
					if (
						transitionEpoch !== undefined &&
						!router.isDecodeEpochCurrent(transitionEpoch)
					) {
						await candidate.deactivate?.({
							operation: "decode",
							epoch: transitionEpoch,
						});
						return false;
					}
				}
				const activeCapabilities =
					(await candidate.capabilities()) ?? capabilities;
				if (
					transitionEpoch !== undefined &&
					!router.isDecodeEpochCurrent(transitionEpoch)
				) {
					await candidate.deactivate?.({
						operation: "decode",
						epoch: transitionEpoch,
					});
					return false;
				}
				router.confirmDecodeSelection(
					preference,
					activeCapabilities,
					transitionEpoch,
				);
				this.rebuildProviders();
				return true;
			} catch (error) {
				if (
					transitionEpoch === undefined ||
					router.isDecodeEpochCurrent(transitionEpoch)
				) {
					router.reportDecodeSelectionFailure(preference, error);
					this.rebuildProviders();
				}
				return false;
			}
		}
		const selected =
			operation === "decode"
				? await this.codecBackends.selectDecode(preference)
				: await this.codecBackends.selectEncode(preference);
		if (operation === "decode") this.rebuildProviders();
		return selected;
	}

	/**
	 * Project codec backend selection onto the headless provider locks.
	 * `null` clears both locks back to the public defaults. The sink is
	 * invoked after every successful decode transition (the pairing
	 * capability); wiring happens once at editor boot.
	 */
	setProviderLockSink(
		sink:
			| ((selection: {
					readonly preference: CodecBackendPreference | null;
			  }) => void | Promise<void>)
			| null,
	): void {
		this.providerLockSink = sink;
	}

	/**
	 * Re-project the current decode selection to the provider-lock sink.
	 * Public so a late-bound session (codec backends initialize before
	 * `bindHeadlessSession`) can converge the document lock to the live
	 * selection once at bind time (#16 H1).
	 */
	async projectCurrentCodecSelection(): Promise<void> {
		await this.projectCodecSelectionToLocks();
	}

	private async projectCodecSelectionToLocks(): Promise<void> {
		const decode = this.codecBackends.getSnapshot().decode.selected;
		await this.providerLockSink?.({ preference: decode });
	}

	async reportCodecFailure(
		operation: "decode" | "encode",
		error: unknown,
	): Promise<void> {
		const terminal =
			error instanceof CodecBackendFailure
				? error.terminal
				: {
						code: "runtime-initialization-failed" as const,
						recoverable: false,
						platformDetail:
							error instanceof Error ? error.message : String(error),
					};
		await this.codecBackends.terminate(operation, terminal);
	}

	async unregister(id: string): Promise<boolean> {
		const feature = this.modules.get(id);
		if (!feature) return false;
		try {
			await feature.dispose?.();
		} catch (error) {
			console.warn(`[plugins] dispose failed for "${id}":`, error);
		}
		injectionDispatcher.unregisterFeature(id);
		capabilityRegistry.unregister(id);
		for (const [backendId, owner] of this.codecBackendOwners) {
			if (owner !== id) continue;
			await this.codecBackends.unregister(backendId);
			this.codecBackendOwners.delete(backendId);
		}
		this.modules.delete(id);
		this.activationPromises.delete(id);
		this.manifests.delete(id);
		this.sources.delete(id);
		this.rebuildProviders();
		this.notify();
		return true;
	}

	getAll(): RimeCutFeatureModule[] {
		return Array.from(this.modules.values());
	}

	has(id: string): boolean {
		return this.modules.has(id);
	}

	getManifest(id: string): PluginManifest | undefined {
		return this.manifests.get(id);
	}

	getLoadedPlugins(): LoadedPluginInfo[] {
		const loaded: LoadedPluginInfo[] = [];
		for (const [id] of this.modules) {
			const manifest = this.manifests.get(id);
			const source = this.sources.get(id);
			if (!manifest || !source) continue;
			loaded.push({ id, manifest, source });
		}
		return loaded;
	}

	getWasmModule(featureId: string): Promise<PluginWasmModule> | null {
		return this.wasmProviders.get(featureId)?.() ?? null;
	}

	getStabilizerService(): StabilizerService {
		return this.stabilizer;
	}
	getCapabilityLookup(): CapabilityLookup {
		return buildCapabilityLookup(capabilityRegistry, {
			resolve: (capability) =>
				this.host?.editor.project.getProviderSelection(capability) ??
				usePreferencesStore.getState().providerSelections[capability],
		});
	}

	getI18nForLocale(locale: string): Record<string, string> {
		const output: Record<string, string> = {};
		for (const feature of this.modules.values()) {
			const bundle = feature.i18n;
			const messages = bundle?.messages[locale];
			if (!bundle || !messages) continue;
			for (const [key, value] of Object.entries(messages)) {
				output[`${bundle.namespace}.${key}`] = value;
			}
		}
		return output;
	}

	async clear(): Promise<void> {
		for (const feature of Array.from(this.modules.values()).reverse()) {
			try {
				await feature.dispose?.();
			} catch (error) {
				console.warn(`[plugins] dispose failed for "${feature.id}":`, error);
			}
		}
		for (const backendId of [...this.codecBackendOwners.keys()]) {
			await this.codecBackends.unregister(backendId);
		}
		this.codecBackendOwners.clear();
		this.modules.clear();
		this.manifests.clear();
		this.sources.clear();
		this.wasmProviders.clear();
		injectionDispatcher.clear();
		capabilityRegistry.clear();
		this.texture = webTexturePipeline;
		this.media = webMediaPipeline;
		this.stabilizer = nullStabilizerService;
		compositorHost.reset();
		this.compositor = compositorHost as unknown as CompositorService;
		this.notify();
	}

	private rebuildProviders(): void {
		const selected = this.codecBackends.getSelected("decode");
		setWebDecodeBackendEpoch(this.codecBackends.getSnapshot().decode.epoch);
		const services = selected?.services;
		this.texture = services?.texture ?? webTexturePipeline;
		this.media = services?.media ?? webMediaPipeline;
		this.stabilizer = nullStabilizerService;
		// A decode backend that contributes no compositor falls back to the
		// public baseline. Both calls are identity-guarded, so re-selecting the
		// same backend no longer resets and reinstalls the provider, which used
		// to release a live native GPU session.
		if (!services) compositorHost.reset();
		this.compositor = compositorHost as unknown as CompositorService;
		for (const featureModule of this.modules.values()) {
			this.installProviders(featureModule);
		}
		// Codec-owned services share opaque frame handles and must stay together.
		// Generic plugin providers may extend the Web baseline, but cannot replace
		// one stage of the selected backend's media/texture/compositor set.
		if (services) {
			this.texture = services.texture;
			this.media = services.media;
			this.compositor = services.compositor;
			compositorHost.install(services.compositor);
		}
	}

	private installProviders(featureModule: RimeCutFeatureModule): void {
		const providers = featureModule.getProviders?.() ?? [];
		for (const entry of providers) {
			switch (entry.capability) {
				case "render.texture.pipeline/v1":
					this.texture = entry.implementation as TexturePipelineService;
					break;
				case "media.runtime.pipeline/v1":
					this.media = entry.implementation as MediaPipelineService;
					break;
				case "feature.video.stabilization/v1":
					this.stabilizer = entry.implementation as StabilizerService;
					break;
				case "render.frame.compositor/v1": {
					const compositor = entry.implementation as CompositorService;
					if (compositor !== this.compositor) {
						this.compositor = compositor;
						compositorHost.install(compositor);
					}
					break;
				}
			}
		}
		if (featureModule.provideWasmModule) {
			this.wasmProviders.set(
				featureModule.id,
				featureModule.provideWasmModule.bind(featureModule),
			);
		}
	}

	private requireHost(): PluginHost {
		if (!this.host) {
			throw new Error("PluginHost is not mounted yet");
		}
		return this.host;
	}
}

export const featureRegistry = new FeatureRegistry();
setMotionGaugePoseSampler(
	(assetId, asset, params, timeUs) =>
		featureRegistry
			.getStabilizerService()
			.sampleSourcePose?.(assetId, asset, params, timeUs) ??
		Promise.resolve(null),
);

// Wire tracking-shared DI so provider-tracking-* packages can reach
// framework services without hardcoded imports back into apps/web
// (docs/rimecut-refactor.md §14.1.5).
setTrackingWasmAccessor((featureId) =>
	featureRegistry.getWasmModule(featureId),
);
setTrackingOnnxFrameNotifier(() => onnxSampler.tick());

// Wire the provider-owned tracker to the generic Web inference Worker host.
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
		const assets = TRACKING_RUNTIME_ASSETS;
		const provider = createYoloWorkerTrackerProvider({
			assets,
			sessionFactory,
		});
		return {
			...provider,
			menuOptions: [
				{
					algorithmId: "yolov8n-track",
					label: "plugin.tracking.model.yolo",
					targetKind: "region" as const,
				},
			],
			dispose() {
				// Method-level teardown is routine (target lost, retry, effect
				// cleanup) and the provider is a registry singleton: disposing the
				// app-lifetime host here permanently broke re-initialization.
				// Disposing the session already terminates its Worker.
				provider.dispose();
			},
		};
	},
});
