import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig } from "vite";
import wasm from "vite-plugin-wasm";
import tauriConfig from "../../apps/tauri/vite.config";
import { createPerformanceObserverPlugin } from "./observer-plugin";

const performanceRoot = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(performanceRoot, "../..");
const observerRuntime = path.resolve(performanceRoot, "observer-runtime.ts");
const browserOnlyTauriReplacements = [
	"/apps/tauri/src/plugins/native-host-runtime.ts",
	"/apps/tauri/src/shims/native-",
	"/apps/tauri/src/shims/runtime-video-cache.ts",
	"/apps/tauri/src/shims/codec-diagnostics.ts",
	"/apps/tauri/src/shims/mobile-gate.tsx",
	"/apps/tauri/src/headless/runtime-engine.ts",
];
const tauriAliases = Array.isArray(tauriConfig.resolve?.alias)
	? tauriConfig.resolve.alias
	: [];
const browserAliases = tauriAliases.filter((alias) => {
	if (typeof alias === "string") return true;
	const replacement = alias.replacement.replace(/\\/g, "/");
	return !browserOnlyTauriReplacements.some((fragment) =>
		replacement.includes(fragment),
	);
});
const browserAppConfig = {
	...tauriConfig,
	resolve: {
		...tauriConfig.resolve,
		dedupe: ["react", "react-dom", "react-router", "react-router-dom"],
		alias: [
			{
				find: "@rimecut/native-host",
				replacement: path.resolve(performanceRoot, "web-native-host.ts"),
			},
			...browserAliases,
		],
	},
};
export default defineConfig(() =>
	mergeConfig(
		browserAppConfig,
		{
			root: performanceRoot,
			css: { postcss: path.resolve(repositoryRoot, "apps/tauri") },
			define: {
				__TAURI_PLATFORM__: JSON.stringify("web"),
			},
			plugins: [createPerformanceObserverPlugin(observerRuntime)],
			worker: {
				format: "es",
				plugins: () => [
					wasm(),
					createPerformanceObserverPlugin(observerRuntime),
				],
			},
			build: {
				outDir: path.resolve(repositoryRoot, "performance-results", "vite"),
				emptyOutDir: true,
				minify: false,
				target: "chrome130",
			},
		},
		false,
	),
);
