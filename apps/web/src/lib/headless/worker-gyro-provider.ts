import type { PluginAssetService, RimeCutFeatureModule } from "@rimecut/api";
import type {
	GyroFilterProvider,
	GyroFusionProvider,
} from "@rimecut/gyro-contract";
import { PLUGIN_CANDIDATES } from "rimecut-plugin-candidates";
import type { PluginCandidate } from "@/lib/plugins/loader";
import type { GyroProviderPair } from "@rimecut/plugin-gyro-stabilizer/runtime";

const FUSION_CAPABILITY = "compute.gyro.fusion/v1";
const FILTER_CAPABILITY = "compute.gyro.filter/v1";

export interface WorkerGyroProviderModule {
	readonly providers: GyroProviderPair;
	dispose(): Promise<void>;
}

function isGyroProviderCandidate(candidate: PluginCandidate): boolean {
	const capabilities = new Set(
		(candidate.manifest.provides ?? []).map(({ capability }) => capability),
	);
	return (
		candidate.manifest.type === "pipeline" &&
		capabilities.has(FUSION_CAPABILITY) &&
		capabilities.has(FILTER_CAPABILITY)
	);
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

function resolveAtomicPair(
	featureModule: RimeCutFeatureModule,
): GyroProviderPair | undefined {
	const declarations = featureModule.getProviders?.() ?? [];
	const fusionEntry = declarations.find(
		(entry) => entry.capability === FUSION_CAPABILITY,
	);
	const filterEntry = declarations.find(
		(entry) => entry.capability === FILTER_CAPABILITY,
	);
	if (
		!fusionEntry ||
		!filterEntry ||
		fusionEntry.providerId !== filterEntry.providerId ||
		fusionEntry.source !== "manifest" ||
		filterEntry.source !== "manifest"
	) {
		return undefined;
	}
	const fusion = fusionEntry.implementation as GyroFusionProvider;
	const filter = filterEntry.implementation as GyroFilterProvider;
	if (
		fusion.methodCatalog !== filter.methodCatalog ||
		fusion.supportsWorkerPreview?.() === false
	) {
		return undefined;
	}
	return { fusion, filter };
}

export async function loadWorkerGyroProviders(
	candidates: readonly PluginCandidate[] = PLUGIN_CANDIDATES,
): Promise<WorkerGyroProviderModule> {
	const failures: string[] = [];
	// A Worker may only select a candidate which declares a Worker-safe entry.
	const available = candidates.filter(isGyroProviderCandidate);
	const priority = (candidate: PluginCandidate) =>
		Number(
			[FUSION_CAPABILITY, FILTER_CAPABILITY].every((capability) =>
				candidate.manifest.provides?.some(
					(entry) =>
						entry.capability === capability && entry.priority === "primary",
				),
			),
		);
	for (const candidate of available.sort(
		(a, b) =>
			priority(b) - priority(a) || a.manifest.id.localeCompare(b.manifest.id),
	)) {
		if (!candidate.loadWorker) continue;
		let featureModule: RimeCutFeatureModule | undefined;
		try {
			featureModule = await candidate.loadWorker();
			if (featureModule.id !== candidate.manifest.id) {
				throw new Error(
					`manifest id ${candidate.manifest.id} does not match module id ${featureModule.id}`,
				);
			}
			await featureModule.initWorker?.({ assets: createAssets(candidate) });
			const providers = resolveAtomicPair(featureModule);
			if (!providers) {
				throw new Error(
					"module does not expose one Worker-capable atomic pair",
				);
			}
			if (failures.length)
				console.warn(
					"[worker-gyro] using fallback provider",
					candidate.manifest.id,
					failures,
				);
			return {
				providers,
				async dispose() {
					await featureModule?.dispose?.();
				},
			};
		} catch (error) {
			try {
				await featureModule?.dispose?.();
			} catch {
				// Preserve the initialization failure; this candidate was never selected.
			}
			failures.push(
				`${candidate.manifest.id}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	throw new Error(
		`no Worker-capable atomic gyro provider pair${failures.length > 0 ? ` (${failures.join("; ")})` : ""}`,
	);
}
