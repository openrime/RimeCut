"use client";

import { useEffect } from "react";

import { useT } from "@/lib/i18n";
import { scopeService } from "@/services/scopes/scope-service";

import { ScopeCanvas } from "./scope-canvas";

/**
 * Horizontal three-scope monitor between the preview canvas and the
 * transport bar. CapCut-style layout — three scopes filling one row,
 * left→right: RGB parade (per-channel columns), RGB overlay (all
 * channels on one axis), Vectorscope (Cb/Cr polar plot).
 *
 * Mounting requests bounded Worker scope updates; unmounting withdraws demand.
 * Pixel analysis and atlas rendering stay in the Render Worker. Main only
 * presents the transferred bitmap, and hidden scopes produce no new samples.
 */
export function ScopePanel() {
	const t = useT("editor.panels");
	useEffect(() => {
		scopeService.attach();
		return () => scopeService.detach();
	}, []);

	return (
		<div className="border-t bg-background flex w-full shrink-0 gap-px overflow-hidden items-stretch">
			<div className="relative flex-1 min-w-0 bg-black">
				<ScopeCanvas
					kind="rgb-parade"
					className="absolute inset-0 h-full w-full"
				/>
				<ScopeLabel>{t("preview.scopes.rgb_parade")}</ScopeLabel>
			</div>
			<div className="relative flex-1 min-w-0 bg-black">
				<ScopeCanvas
					kind="rgb-overlay"
					className="absolute inset-0 h-full w-full"
				/>
				<ScopeLabel>{t("preview.scopes.rgb_overlay")}</ScopeLabel>
			</div>
			{/* Vectorscope: 1:1 square, drives the panel's height.
			    `h-48` (192px) → 192×192 vectorscope. The waveform siblings
			    stretch to match via `items-stretch`; their <canvas> children
			    are `absolute inset-0` so their intrinsic 320×320 pixel grid
			    does NOT contribute to the flex row's natural height (which
			    would otherwise pull the row up to 320px and break the
			    "vectorscope height = panel height" invariant). Change this
			    one value to resize the whole scope row. */}
			<div className="relative h-48 aspect-square shrink-0 bg-black">
				<ScopeCanvas
					kind="vectorscope"
					className="absolute inset-0 h-full w-full"
				/>
				<ScopeLabel>{t("preview.scopes.vectorscope")}</ScopeLabel>
			</div>
		</div>
	);
}

// Overlay label anchored to the top-left of each scope; kept small and
// non-interactive so the scope image itself dominates.
function ScopeLabel({ children }: { children: React.ReactNode }) {
	return (
		<span className="pointer-events-none absolute left-1.5 top-1 text-[10px] font-mono text-white/60">
			{children}
		</span>
	);
}
