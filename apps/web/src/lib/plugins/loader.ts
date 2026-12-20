import type {
	CapabilityProvider,
	PluginManifest,
	RimeCutPlatform,
	RimeCutFeatureModule,
} from "@rimecut/api";
import { validatePluginManifest } from "@rimecut/api";
import {
	LOCALES,
	mergeExternalBundles,
	type Locale,
	type MessageBag,
} from "@/lib/i18n";
import { PLUGIN_CANDIDATES } from "rimecut-plugin-candidates";
import { usePreferencesStore } from "@/stores/preferences-store";
import { mediaFormatRegistry } from "./format-registry";
import { resolveFeatureOrder } from "./dependency-order";
import {
	capabilityRegistry,
	CapabilityRequirementError,
	preflightCapabilityRequirements,
} from "./capability-registry";
import { featureRegistry } from "./registry";
import { getCurrentPlatform } from "./platform";
import { startupTimer } from "./startup-timing";
import { DEFERRED_PLUGIN_IDS, planPluginActivation } from "./activation-plan";
import {
	formatLoadingItemLabel,
	reportProjectLoadingProgress,
} from "@/lib/project/loading-progress";

import { applyPluginParams } from "./param-integration";

export type PluginAssetResolver = (relativePath: string) => string;

export interface PluginCandidate {
	readonly manifest: PluginManifest;
	/** Host-owned audit result; external candidates cannot self-authorize background activation. */
	readonly allowDeferredActivation?: boolean;
	readonly load: () => Promise<RimeCutFeatureModule>;
	readonly source: string;
	readonly resolveAsset?: PluginAssetResolver;
	/**
	 * Worker-safe loading entry for the render Worker realm. Packages that
	 * ship a UI-free runtime entry (e.g. `@rimecut/plugin-gyro-stabilizer/runtime`)
	 * declare it here; the Worker bootstrap loads ONLY candidates that
	 * provide it. Omitted → the plugin never loads in the Worker.
	 */
	readonly loadWorker?: () => Promise<RimeCutFeatureModule>;
}

export interface DiscoveredLocalPlugin {
	readonly manifest: PluginManifest;
	readonly load: () => Promise<RimeCutFeatureModule>;
	readonly source: string;
	readonly resolveAsset?: PluginAssetResolver;
}

type LocalPluginDiscoverer = () => Promise<readonly DiscoveredLocalPlugin[]>;

const IS_PLUGINS_DISABLED = process.env.NEXT_PUBLIC_DISABLE_PLUGINS === "1";
const bundledCandidates: PluginCandidate[] = [];
let localPluginDiscoverer: LocalPluginDiscoverer | null = null;
let loadPromise: Promise<void> | null = null;
let backgroundCandidates: PluginCandidate[] = [];
let lateCandidates: PluginCandidate[] = [];
let backgroundPromise: Promise<void> | null = null;
let activationQueue: Promise<void> = Promise.resolve();
let derivedPublisher: (() => void) | null = null;

export function setPluginDerivedPublisher(publish: () => void): void {
	derivedPublisher = publish;
}

async function drainBackgroundCandidates(
	candidates: readonly PluginCandidate[],
	yieldBetween: boolean,
): Promise<void> {
	for (const candidate of candidates) {
		if (yieldBetween)
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
		const before = featureRegistry.getAll().length;
		const activation = activationQueue.then(() =>
			activateCandidates([candidate], false),
		);
		activationQueue = activation.catch((error) =>
			console.error("[plugins] optional activation failed:", error),
		);
		await activation;
		if (featureRegistry.getAll().length > before) {
			mergePluginI18n();
			mediaFormatRegistry.build();
			applyPluginParams();
			derivedPublisher?.();
		}
	}
}

export function ensureOptionalPlugins(): Promise<void> {
	if (backgroundCandidates.length === 0 && lateCandidates.length === 0)
		return backgroundPromise ?? Promise.resolve();
	const candidates = backgroundCandidates;
	backgroundCandidates = [];
	backgroundPromise ??= (async () => {
		await loadPromise;
		await drainBackgroundCandidates(candidates, true);
	})();
	return backgroundPromise;
}

export async function ensureAllPlugins(): Promise<void> {
	await loadPromise;
	if (backgroundPromise) await backgroundPromise;
	if (backgroundCandidates.length > 0) {
		const candidates = backgroundCandidates;
		backgroundCandidates = [];
		backgroundPromise = (async () => {
			await activationQueue;
			await drainBackgroundCandidates(candidates, false);
		})();
		await backgroundPromise;
	}
	if (lateCandidates.length > 0) {
		const candidates = lateCandidates;
		lateCandidates = [];
		backgroundPromise = (async () => {
			await activationQueue;
			await drainBackgroundCandidates(candidates, false);
		})();
		await backgroundPromise;
	}
}

// Public default: web-codec always ships so the zero-plugin
// distribution can satisfy `runtime.media.codec/v1`
// (docs/rimecut-refactor.md §14.2.6). Content plugins and
// optional providers only load when NEXT_PUBLIC_DISABLE_PLUGINS !== "1".
const WEB_CODEC_CANDIDATE: PluginCandidate = {
	manifest: {
		id: "org.rimecut.web-codec",
		type: "pipeline",
		apiVersion: "^0.5.0",
		provides: [
			{
				capability: "runtime.media.codec/v1",
				priority: "fallback",
			},
			{
				capability: "runtime.gpu.device/v1",
				priority: "fallback",
			},
		],
	},
	load: async () => {
		const imported = await import("@rimecut/provider-web-codec");
		return imported.default(getCurrentPlatform());
	},
	source: "workspace:@rimecut/provider-web-codec",
};

const STATIC_CANDIDATES: readonly PluginCandidate[] = IS_PLUGINS_DISABLED
	? [WEB_CODEC_CANDIDATE]
	: [
			WEB_CODEC_CANDIDATE,
			{
				allowDeferredActivation: true,
				manifest: {
					id: "map-view",
					activation: "empty-project-background",
					type: "content",
					apiVersion: "^0.5.0",
				},
				load: async () => {
					const imported = await import("@rimecut/plugin-map-view");
					return imported.default;
				},
				source: "workspace:@rimecut/plugin-map-view",
			},
			...PLUGIN_CANDIDATES,
		];

export function registerBundledFeature(candidate: PluginCandidate): void {
	bundledCandidates.push(candidate);
}

export function setLocalPluginDiscoverer(
	discoverer: LocalPluginDiscoverer,
): void {
	localPluginDiscoverer = discoverer;
}

export async function discoverLocalPlugins(): Promise<
	readonly DiscoveredLocalPlugin[]
> {
	if (!localPluginDiscoverer || IS_PLUGINS_DISABLED) return [];
	try {
		return await localPluginDiscoverer();
	} catch (error) {
		console.error("[plugins] local plugin discovery failed:", error);
		return [];
	}
}

export function loadPlugins(emptyProject = false): Promise<void> {
	loadPromise ??= loadPluginsOnce(emptyProject);
	return loadPromise;
}

async function loadPluginsOnce(emptyProject: boolean): Promise<void> {
	console.log("[plugins] loading feature modules");
	reportProjectLoadingProgress("Discovering plugins...");
	const localPlugins = await startupTimer.measure(
		"plugins.discovery",
		discoverLocalPlugins,
	);
	const candidates: PluginCandidate[] = [
		...bundledCandidates,
		...localPlugins.map((plugin) => ({
			manifest: plugin.manifest,
			allowDeferredActivation: false,
			load: plugin.load,
			source: plugin.source,
			resolveAsset: plugin.resolveAsset,
		})),
		...STATIC_CANDIDATES,
	];

	const deferredCandidateIds = new Set(
		candidates
			.filter(
				({ manifest, allowDeferredActivation }) =>
					allowDeferredActivation === true &&
					DEFERRED_PLUGIN_IDS.has(manifest.id),
			)
			.map(({ manifest }) => manifest.id),
	);
	const deferred = planPluginActivation(
		candidates.map(({ manifest }) => manifest),
		emptyProject,
		deferredCandidateIds,
	);
	backgroundCandidates = candidates.filter(
		({ manifest, allowDeferredActivation }) =>
			allowDeferredActivation === true &&
			deferred.has(manifest.id) &&
			manifest.activation === "empty-project-background",
	);
	lateCandidates = candidates.filter(
		({ manifest, allowDeferredActivation }) =>
			allowDeferredActivation === true &&
			deferred.has(manifest.id) &&
			manifest.activation === "after-editor-ready",
	);
	await activateCandidates(
		candidates.filter(({ manifest }) => !deferred.has(manifest.id)),
		true,
	);
}

async function activateCandidates(
	candidates: readonly PluginCandidate[],
	selectCodec: boolean,
): Promise<void> {
	const pending = await loadAndValidateCandidates(
		candidates,
		getCurrentPlatform(),
		selectCodec,
	);
	const preflight = preflightCapabilityRequirements(
		pending.map((candidate) => ({
			pluginId: candidate.module.id,
			source: candidate.source,
			provides: candidate.manifest.provides,
			providers: candidate.providers,
			requiresCapabilities: candidate.manifest.requiresCapabilities,
		})),
	);
	for (const error of preflight.rejected.values()) {
		console.error(
			`[plugins] refusing capability-dependent plugin:`,
			error.message,
		);
	}
	const eligible = pending.filter(
		(candidate) => !preflight.rejected.has(candidate.module.id),
	);
	const loadedIds = new Set(
		featureRegistry.getAll().map((module) => module.id),
	);
	const resolution = resolveFeatureOrder(
		eligible.map((candidate) => ({
			id: candidate.module.id,
			requires: candidate.manifest.requires ?? candidate.module.requires ?? [],
			candidate,
		})),
		loadedIds,
	);
	const blocked = [...resolution.blocked];
	let waiting = [...resolution.ordered];
	let initializedCount = 0;
	const totalToInitialize = resolution.ordered.length;
	while (waiting.length > 0) {
		const deferred = [] as typeof waiting;
		let registered = false;
		for (const feature of waiting) {
			const missingFeatures = feature.requires.filter(
				(id) => !featureRegistry.has(id),
			);
			const missingCapabilities = (
				feature.candidate.manifest.requiresCapabilities ?? []
			).filter((capability) => !capabilityRegistry.has(capability));
			if (missingFeatures.length > 0 || missingCapabilities.length > 0) {
				deferred.push(feature);
				continue;
			}
			initializedCount++;
			if (selectCodec) {
				const label = formatLoadingItemLabel(
					feature.candidate.module.name || feature.id,
					feature.id,
				);
				reportProjectLoadingProgress(
					`Initializing plugin: ${label} (${initializedCount}/${totalToInitialize})`,
				);
			}
			registered =
				(await startupTimer.measure(
					"plugins.init",
					() =>
						featureRegistry.register(
							feature.candidate.module,
							feature.candidate.manifest,
							feature.candidate.source,
							feature.candidate.resolveAsset,
							{
								availableCapabilities: new Set(
									capabilityRegistry
										.listCapabilities()
										.filter(({ providers }) => providers.length > 0)
										.map(({ capability }) => capability),
								),
								providers: feature.candidate.providers,
							},
						),
					feature.id,
				)) || registered;
		}
		if (!registered) {
			blocked.push(...deferred);
			break;
		}
		waiting = deferred;
	}
	for (const feature of blocked) {
		const missingFeatures = feature.requires.filter(
			(id) => !featureRegistry.has(id),
		);
		const missingCapabilities = (
			feature.candidate.manifest.requiresCapabilities ?? []
		).filter((capability) => !capabilityRegistry.has(capability));
		if (missingCapabilities.length > 0) {
			const error = new CapabilityRequirementError(
				feature.id,
				feature.candidate.source,
				missingCapabilities,
			);
			console.error(
				`[plugins] refusing capability-dependent plugin:`,
				error.message,
			);
			continue;
		}
		console.warn(
			`[plugins] skipping "${feature.id}"; missing required features: ${missingFeatures.join(", ")}`,
		);
	}

	if (selectCodec) {
		reportProjectLoadingProgress("Activating codec backend...");
		await startupTimer.measure("plugins.codec-selection", () =>
			featureRegistry.initializeCodecBackends(
				usePreferencesStore.getState().codec,
			),
		);
	}

	mergePluginI18n();
	mediaFormatRegistry.build();
	featureRegistry.notifyPluginsChanged();
	if (
		selectCodec ||
		candidates.some((candidate) => featureRegistry.has(candidate.manifest.id))
	) {
		derivedPublisher?.();
	}
}

export async function loadAndValidateCandidates(
	candidates: readonly PluginCandidate[],
	platform: RimeCutPlatform,
	reportProgress = false,
): Promise<
	Array<{
		manifest: PluginManifest;
		module: RimeCutFeatureModule;
		source: string;
		providers: readonly CapabilityProvider[];
		resolveAsset?: PluginAssetResolver;
	}>
> {
	interface IndexedCandidate {
		readonly index: number;
		readonly candidate: PluginCandidate;
	}
	const groupsById = new Map<string, IndexedCandidate[]>();
	for (let index = 0; index < candidates.length; index++) {
		const candidate = candidates[index];
		const validation = validatePluginManifest(candidate.manifest);
		if (!validation.valid) {
			console.warn(
				`[plugins] invalid manifest from ${candidate.source}: ${validation.errors.join("; ")}`,
			);
			continue;
		}
		if (
			candidate.manifest.platforms &&
			!candidate.manifest.platforms.includes(platform)
		) {
			console.info(
				`[plugins] skipping "${candidate.manifest.id}" on unsupported platform "${platform}"`,
			);
			continue;
		}
		const group = groupsById.get(candidate.manifest.id);
		if (group) {
			group.push({ index, candidate });
		} else {
			groupsById.set(candidate.manifest.id, [{ index, candidate }]);
		}
	}

	const totalGroups = groupsById.size;
	let completedGroups = 0;
	const resolved = await Promise.all(
		Array.from(groupsById.entries(), async ([manifestId, group]) => {
			if (reportProgress) {
				reportProjectLoadingProgress(
					`Loading plugin: ${manifestId} (${completedGroups + 1}/${totalGroups})`,
				);
			}
			for (let pos = 0; pos < group.length; pos++) {
				const { index, candidate } = group[pos];
				try {
					const feature = await startupTimer.measure(
						"plugins.import",
						() => candidate.load(),
						candidate.manifest.id,
					);
					for (let rest = pos + 1; rest < group.length; rest++) {
						const duplicate = group[rest].candidate;
						console.info(
							`[plugins] ignoring lower-priority duplicate "${duplicate.manifest.id}" from ${duplicate.source}`,
						);
					}
					completedGroups++;
					if (reportProgress) {
						const label = formatLoadingItemLabel(
							feature.name || manifestId,
							manifestId,
						);
						reportProjectLoadingProgress(
							`Loaded plugin: ${label} (${completedGroups}/${totalGroups})`,
						);
					}
					return {
						index,
						accepted: {
							manifest: candidate.manifest,
							module: feature,
							source: candidate.source,
							providers: feature.getProviders?.() ?? [],
							resolveAsset: candidate.resolveAsset,
						},
					};
				} catch (error) {
					console.error(`[plugins] failed to load ${candidate.source}:`, error);
				}
			}
			completedGroups++;
			return null;
		}),
	);

	return resolved
		.filter((entry): entry is NonNullable<typeof entry> => entry !== null)
		.sort((a, b) => a.index - b.index)
		.map((entry) => entry.accepted);
}

function mergePluginI18n(): void {
	const perLocale: Partial<Record<Locale, MessageBag>> = {};
	for (const locale of LOCALES) {
		const bag = featureRegistry.getI18nForLocale(locale);
		if (Object.keys(bag).length > 0) perLocale[locale] = bag;
	}
	if (Object.keys(perLocale).length > 0) mergeExternalBundles(perLocale);
}
