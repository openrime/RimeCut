import type { CapabilityLookup, CapabilityProvider } from "./capability";
import type { AnyInjectionHandler } from "./injection-points";
import type {
	CompositorService,
	MediaPipelineService,
	StabilizerService,
	TexturePipelineService,
} from "./pipelines";
import type { RimeCutPlatform } from "./plugin-manifest";
import type {
	PluginEditorAPI,
	PluginHost,
	PluginI18nBundle,
	PluginUI,
} from "./types";

export interface PluginAssetService {
	resolve(relativePath: string): string;
	read(relativePath: string): Promise<ArrayBuffer>;
}

export interface WorkerPluginServices {
	readonly assets: PluginAssetService;
}
export type PluginWasmModule = object;

export interface PluginHostServices {
	readonly platform: RimeCutPlatform;
	readonly texture: TexturePipelineService;
	readonly media: MediaPipelineService;
	readonly compositor: CompositorService;
	readonly stabilizer: StabilizerService;
	readonly editor: PluginEditorAPI;
	readonly ui: PluginUI;
	readonly host: PluginHost;
	readonly assets: PluginAssetService;
	readonly capabilities: CapabilityLookup;
	hasFeature(featureId: string): boolean;
}

export interface RimeCutFeatureModule {
	readonly id: string;
	readonly name: string;
	readonly requires?: readonly string[];
	readonly i18n?: PluginI18nBundle;
	init?(services: PluginHostServices): void | Promise<void>;
	/** Initialize a provider-only module inside a Worker without UI host services. */
	initWorker?(services: WorkerPluginServices): void | Promise<void>;
	getHandlers(): readonly AnyInjectionHandler[];
	/**
	 * Capability providers declared by this feature's manifest. The loader
	 * requires an exact capability/provider match and rejects every source
	 * other than `manifest`.
	 */
	getProviders?(): readonly CapabilityProvider[];
	provideWasmModule?(): Promise<PluginWasmModule>;
	dispose?(): void | Promise<void>;
}
