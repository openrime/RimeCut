import { initializeDesktopUpdater } from "./tauri/updater";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import App from "./App";
import "./styles/globals.css";
import {
	registerBundledFeature,
	setLocalPluginDiscoverer,
} from "@/lib/plugins/loader";
import { discoverTauriPlugins } from "./plugins/discover-plugins";
import { videoCache as runtimeVideoCache } from "./shims/runtime-video-cache";
import { setRendererVideoCache } from "@/services/renderer/video-cache-resolver";
import { PLUGIN_CANDIDATES } from "rimecut-plugin-candidates";

if (import.meta.env.VITE_RIMECUT_E2E_WEBDRIVER === "1") {
	void import("./tauri/e2e-webdriver-bridge").then(
		({ installRimeCutE2eWebdriverBridge }) =>
			installRimeCutE2eWebdriverBridge(),
	);
}

document.addEventListener("gesturestart", (e) => e.preventDefault());
document.addEventListener(
	"touchmove",
	(e) => {
		if (e.touches.length > 1) e.preventDefault();
	},
	{ passive: false },
);

document.getElementById("splash")?.remove();

// Compiled candidates share module instances with the editor's static runtime
// imports. A discovered copy of the same plugin must not replace that state.
if (process.env.NEXT_PUBLIC_DISABLE_PLUGINS !== "1") {
	for (const candidate of PLUGIN_CANDIDATES) registerBundledFeature(candidate);
}
setLocalPluginDiscoverer(discoverTauriPlugins);
setRendererVideoCache(runtimeVideoCache);
void initializeDesktopUpdater().catch(() =>
	console.warn("[updater] initialization failed"),
);
const root = document.getElementById("root");
if (!root) throw new Error("RimeCut root element is missing");
createRoot(root).render(
	<StrictMode>
		<BrowserRouter>
			<App />
		</BrowserRouter>
	</StrictMode>,
);
