"use client";

import { UpdateIndicator } from "../dialogs/about-dialog";

import { DownloadIndicator } from "./download-indicator";
import { FpsReadout } from "./fps-readout";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";

/**
 * Editor status bar shown at the very bottom of the desktop editor shell.
 *
 * Left half — `<DownloadIndicator />` renders a live chip while a
 * background download is in flight (currently populated by Freesound sound
 * inserts via `useDownloadTracker`). Empty otherwise; the log-line
 * surface from `docs/rimecut-feature-dev-status-bar-design.md` Phase 2 is
 * still pending.
 *
 * Right half — `<FpsReadout />` reports rAF + Preview + Decoder +
 * Composition + ONNX FPS.
 */
function PluginStatusItems() {
	const items = injectionDispatcher
		.dispatch("ui.statusBar", undefined)
		.filter((item) => item != null);
	if (items.length === 0) return null;
	return (
		<div className="flex items-center gap-2">
			{items.map((item, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: injection slots have no stable identities in the existing dispatcher contract.
				<span key={`plugin-status-${index}`}>{item}</span>
			))}
		</div>
	);
}

export function StatusBar() {
	return (
		<div
			role="status"
			aria-live="off"
			className="grid grid-cols-2 h-6 shrink-0 items-center gap-3 border-t border-border bg-sidebar px-3 text-xs text-muted-foreground"
		>
			<div className="flex items-center gap-2">
				<DownloadIndicator />
				<UpdateIndicator />
				<PluginStatusItems />
			</div>
			<FpsReadout />
		</div>
	);
}
