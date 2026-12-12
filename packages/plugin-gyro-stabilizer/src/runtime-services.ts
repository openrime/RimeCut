import type {
	GyroFilterProvider,
	GyroSyncProvider,
	GyroFusionProvider,
} from "@rimecut/gyro-contract";
import type { PluginHostServices, TexturePipelineService } from "@rimecut/api";
import { setGyroWasmAssetService } from "@rimecut/gyro-engine-wasm";
import { setActiveGyroProviders } from "./method-catalog";

let services: PluginHostServices | null = null;

export function setGyroFeatureServices(next: PluginHostServices): void {
	services = next;
	setGyroWasmAssetService(next.assets);
	const fusion = next.capabilities.get("compute.gyro.fusion/v1") as
		| GyroFusionProvider
		| undefined;
	const filter = next.capabilities.get("compute.gyro.filter/v1") as
		| GyroFilterProvider
		| undefined;
	if (!fusion || !filter) {
		throw new Error("gyro providers are unavailable");
	}
	setActiveGyroProviders(fusion, filter);
}

export function getGyroTexturePipeline(): TexturePipelineService {
	if (!services)
		throw new Error("Gyro Stabilizer feature module is not initialized");
	return services.texture;
}

export function getGyroCapabilities(): PluginHostServices["capabilities"] {
	if (!services)
		throw new Error("Gyro Stabilizer feature module is not initialized");
	return services.capabilities;
}

export function notifyStabilizationUpdated(): void {
	globalThis.window?.dispatchEvent(new Event("rimecut-stabilization-updated"));
}

export function getGyroSyncProvider(): GyroSyncProvider | undefined {
	return services?.capabilities.get("compute.gyro.sync/v1");
}
