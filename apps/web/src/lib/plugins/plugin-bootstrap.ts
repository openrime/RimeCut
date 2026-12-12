import type {
	CapabilityProvider,
	PluginManifest,
	RimeCutPlatform,
	RimeCutFeatureModule,
} from "@rimecut/api";
import { validatePluginManifest } from "@rimecut/api";
import type { PluginAssetResolver } from "./loader";

export interface PluginCandidate {
	readonly manifest: PluginManifest;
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

export interface AcceptedCandidate {
	manifest: PluginManifest;
	module: RimeCutFeatureModule;
	source: string;
	providers: readonly CapabilityProvider[];
	resolveAsset?: PluginAssetResolver;
}

/**
 * Validate candidates against the manifest contract and drop duplicates by
 * plugin id (first wins, matching the main-thread loader semantics).
 */
export async function loadAndValidateCandidates(
	candidates: readonly PluginCandidate[],
	platform: RimeCutPlatform,
): Promise<AcceptedCandidate[]> {
	const accepted: AcceptedCandidate[] = [];
	const seen = new Set<string>();
	for (const candidate of candidates) {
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
		if (seen.has(candidate.manifest.id)) {
			console.info(
				`[plugins] ignoring lower-priority duplicate "${candidate.manifest.id}" from ${candidate.source}`,
			);
			continue;
		}
		try {
			const feature = await candidate.load();
			seen.add(candidate.manifest.id);
			accepted.push({
				manifest: candidate.manifest,
				module: feature,
				source: candidate.source,
				providers: feature.getProviders?.() ?? [],
				resolveAsset: candidate.resolveAsset,
			});
		} catch (error) {
			console.error(`[plugins] failed to load ${candidate.source}:`, error);
		}
	}
	return accepted;
}
