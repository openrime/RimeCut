import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import "../../apps/tauri/src/styles/globals.css";
import { installPerformanceObserver } from "./observer-runtime";
import appPackage from "../../apps/web/package.json";

const performanceWindow = window as typeof window & {
	__RIMECUT_E2E__?: boolean;
};
performanceWindow.__RIMECUT_E2E__ = true;
installPerformanceObserver();
const version = document.createElement("meta");
version.name = "rimecut-version";
version.content = appPackage.version;
document.head.append(version);
document.getElementById("splash")?.remove();
const root = document.getElementById("root");
if (!root) throw new Error("RimeCut root element is missing");
// The performance API and E2E marker must exist before the shared app evaluates.
const { default: App } = await import("../../apps/tauri/src/App.tsx");
createRoot(root).render(
	<StrictMode>
		<BrowserRouter>
			<App />
		</BrowserRouter>
	</StrictMode>,
);
