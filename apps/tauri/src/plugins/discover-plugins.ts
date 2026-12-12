import * as GyroEngineWasmRuntime from "@rimecut/gyro-engine-wasm";
import * as GyroContractRuntime from "@rimecut/gyro-contract";
import * as MediaTelemetryRuntime from "@rimecut/media-telemetry";
import * as PanoramaSharedRuntime from "@rimecut/panorama-contract";
import * as TrackingContractRuntime from "@rimecut/tracking-contract";
import * as ProviderDirectRuntime from "@rimecut/provider-panorama-direct";
import * as ProviderGyroRuntime from "@rimecut/provider-gyro";
import * as ProviderTrackingRuntime from "@rimecut/provider-tracking";
import * as ReactRuntime from "react";
import * as ReactJsxRuntime from "react/jsx-runtime";
import * as RimecutWasmRuntime from "rimecut-wasm";
import * as MediabunnyRuntime from "mediabunny";
import * as NativeHostRuntime from "./native-host-runtime";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import type { PluginManifest, RimeCutFeatureModule } from "@rimecut/api";
import type { DiscoveredLocalPlugin } from "@/lib/plugins/loader";
import { PLUGIN_CANDIDATES } from "rimecut-plugin-candidates";
import {
	createStagedModuleGraphUrl,
	DEFAULT_STAGED_MODULE_LIMITS,
	releaseStagedModuleGraph,
	pluginEntryRelativePath,
} from "./runtime-module-bridge";
import {
	API_RUNTIME_MODULES,
	validateHostRuntimeModules,
} from "./host-runtime-modules";

export const HOST_RUNTIME_MODULES: Readonly<Record<string, object>> = {
	"@rimecut/gyro-engine-wasm": GyroEngineWasmRuntime,
	"@rimecut/gyro-contract": GyroContractRuntime,
	"@rimecut/media-telemetry": MediaTelemetryRuntime,
	"@rimecut/panorama-contract": PanoramaSharedRuntime,
	"@rimecut/tracking-contract": TrackingContractRuntime,
	...API_RUNTIME_MODULES,
	"@rimecut/provider-panorama-direct": ProviderDirectRuntime,
	"@rimecut/provider-gyro": ProviderGyroRuntime,
	"@rimecut/provider-tracking": ProviderTrackingRuntime,
	"rimecut-wasm": RimecutWasmRuntime,
	mediabunny: MediabunnyRuntime,
	react: ReactRuntime,
	"react/jsx-runtime": ReactJsxRuntime,
	"@rimecut/native-host": NativeHostRuntime,
};
validateHostRuntimeModules(HOST_RUNTIME_MODULES);

interface NativeDiscoveredPlugin {
	readonly manifest: PluginManifest;
	readonly entryPath: string;
	readonly rootPath: string;
}

function pluginNativePath(rootPath: string, relativePath: string): string {
	if (
		relativePath.length === 0 ||
		relativePath.startsWith("/") ||
		relativePath.startsWith("\\") ||
		relativePath.split(/[\\/]/).some((part) => part === "..")
	) {
		throw new Error(`Invalid plugin asset path: ${relativePath}`);
	}
	const separator = rootPath.includes("\\") ? "\\" : "/";
	return `${rootPath}${separator}${relativePath
		.split(/[\\/]/)
		.join(separator)}`;
}

function resolvePluginAsset(rootPath: string, relativePath: string): string {
	return convertFileSrc(pluginNativePath(rootPath, relativePath));
}

async function loadPluginModuleSource(
	rootPath: string,
	relativePath: string,
): Promise<string> {
	const url = resolvePluginAsset(rootPath, relativePath);
	let response: Response;
	try {
		response = await fetch(url);
	} catch (error) {
		throw new Error(
			`Could not read staged plugin module ${relativePath}: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
	if (!response.ok) {
		throw new Error(
			`Could not read staged plugin module ${relativePath}: HTTP ${response.status}`,
		);
	}
	const declaredLength = response.headers.get("content-length");
	if (
		declaredLength !== null &&
		Number(declaredLength) > DEFAULT_STAGED_MODULE_LIMITS.maxModuleBytes
	) {
		throw new Error(
			`Staged plugin module ${relativePath} exceeds the per-module limit of ${DEFAULT_STAGED_MODULE_LIMITS.maxModuleBytes} bytes`,
		);
	}
	return response.text();
}

export async function discoverTauriPlugins(): Promise<
	readonly DiscoveredLocalPlugin[]
> {
	const discovered = await invoke<NativeDiscoveredPlugin[]>("discover_plugins");
	const plugins: DiscoveredLocalPlugin[] = [];
	const bundledIds = new Set(
		PLUGIN_CANDIDATES.map(({ manifest }) => manifest.id),
	);
	for (const candidate of discovered) {
		// These ids are registered as bundled by main.tsx. Evaluating their
		// external copies would create duplicate framework/provider singletons.
		if (bundledIds.has(candidate.manifest.id)) continue;
		plugins.push({
			manifest: candidate.manifest,
			source: candidate.entryPath,
			resolveAsset: (relativePath) =>
				resolvePluginAsset(candidate.rootPath, relativePath),
			load: async () => {
				const url = await createStagedModuleGraphUrl({
					rootPath: candidate.rootPath,
					entryPath: candidate.entryPath,
					entrySource: await loadPluginModuleSource(
						candidate.rootPath,
						pluginEntryRelativePath(candidate.rootPath, candidate.entryPath),
					),
					modules: HOST_RUNTIME_MODULES,
					loadSource: (relativePath) =>
						loadPluginModuleSource(candidate.rootPath, relativePath),
					resolveAssetUrl: (relativePath) =>
						resolvePluginAsset(candidate.rootPath, relativePath),
				});
				// External plugins are runtime-selected and loaded from user-controlled paths.
				// The graph URLs live until pagehide so lazy imports keep working.
				try {
					const imported = await import(/* @vite-ignore */ url);
					const module = (imported.default ??
						imported.featureModule) as RimeCutFeatureModule;
					if (!module?.id) {
						console.warn(
							`[plugins] ${candidate.entryPath} has no Feature Module export`,
						);
						releaseStagedModuleGraph(url);
						throw new Error("Plugin has no Feature Module export");
					}
					return module;
				} catch (error) {
					releaseStagedModuleGraph(url);
					throw error;
				}
			},
		});
	}
	return plugins;
}
