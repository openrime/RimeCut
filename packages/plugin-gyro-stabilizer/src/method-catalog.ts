import type {
	GyroFilterProvider,
	GyroFusionProvider,
	GyroMethodCatalog,
	GyroProcessingMode,
	GyroSmoothingMethodDescriptor,
} from "@rimecut/gyro-contract";
import {
	PUBLIC_GYRO_METHOD_CATALOG,
	resolveGyroMethodSelection,
	transitionGyroMethodSelection,
} from "@rimecut/gyro-contract";
export { transitionGyroMethodSelection };

const validated = new WeakSet<GyroMethodCatalog>();
function validateCatalog(catalog: GyroMethodCatalog): void {
	if (validated.has(catalog)) return;
	for (const methods of [catalog.fusion, catalog.smoothing]) {
		const seen = new Set<string>();
		for (const method of methods) {
			if (seen.has(method.id))
				throw new Error(`Duplicate gyro method ID: ${method.id}`);
			seen.add(method.id);
		}
	}
	validated.add(catalog);
}

let activeCatalog: GyroMethodCatalog = PUBLIC_GYRO_METHOD_CATALOG;

export function setActiveGyroMethodCatalog(
	catalog: GyroMethodCatalog | null,
): void {
	activeCatalog = catalog ?? PUBLIC_GYRO_METHOD_CATALOG;
}

export function setActiveGyroProviders(
	fusion: GyroFusionProvider,
	filter: GyroFilterProvider,
): void {
	if (fusion.methodCatalog !== filter.methodCatalog) {
		throw new Error("gyro providers must expose one atomic method catalog");
	}
	validateCatalog(fusion.methodCatalog);
	activeCatalog = fusion.methodCatalog;
}

export function getActiveGyroMethodCatalog(
	asset?: Readonly<Record<string, unknown>>,
): GyroMethodCatalog {
	if (!asset) return activeCatalog;
	if (activeCatalog.resolveForAsset)
		return activeCatalog.resolveForAsset(asset);
	const gyro = asset.gyro as Record<string, unknown> | undefined;
	if (!gyro?.hasImu && !gyro?.hasQuaternions && !gyro?.hasCurrentOrientations) {
		return { ...activeCatalog, modes: [], fusion: [], smoothing: [] };
	}
	return gyro.hasImu
		? activeCatalog
		: {
				...activeCatalog,
				modes: activeCatalog.modes.filter((mode) => mode === "offline"),
			};
}

export function getAvailableGyroModes(
	asset?: Readonly<Record<string, unknown>>,
): readonly GyroProcessingMode[] {
	return getActiveGyroMethodCatalog(asset).modes;
}

export function getAvailableGyroFusionMethods(
	mode: GyroProcessingMode,
	asset?: Readonly<Record<string, unknown>>,
) {
	return getActiveGyroMethodCatalog(asset).fusion.filter((method) =>
		method.modes.includes(mode),
	);
}

export function getAvailableGyroSmoothingMethods(
	mode: GyroProcessingMode,
	panoramic: boolean,
	asset?: Readonly<Record<string, unknown>>,
): readonly GyroSmoothingMethodDescriptor[] {
	return getActiveGyroMethodCatalog(asset).smoothing.filter(
		(method) =>
			method.modes.includes(mode) &&
			(method.scope === "all" ||
				(panoramic ? method.scope === "panorama" : method.scope === "flat")),
	);
}

export function resolveAvailableGyroSelection(
	input: {
		readonly mode?: unknown;
		readonly fusion?: unknown;
		readonly smoothing?: unknown;
		readonly panoramic: boolean;
	},
	asset?: Readonly<Record<string, unknown>>,
) {
	return resolveGyroMethodSelection(getActiveGyroMethodCatalog(asset), input);
}
