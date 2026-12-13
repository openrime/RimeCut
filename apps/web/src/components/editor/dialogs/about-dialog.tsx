"use client";

import { useSyncExternalStore } from "react";
import { desktopUpdater } from "@/lib/desktop-updater";
import { useT } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
	DialogDescription,
} from "@/components/ui/dialog";

export function useDesktopUpdate() {
	return useSyncExternalStore(
		desktopUpdater.subscribe,
		desktopUpdater.getState,
		desktopUpdater.getState,
	);
}

export function AboutDialog() {
	const state = useDesktopUpdate();
	const t = useT("common");
	const busy = state.phase === "checking";
	return (
		<Dialog open={state.aboutOpen} onOpenChange={desktopUpdater.setAboutOpen}>
			<DialogContent data-testid="about-dialog">
				<DialogHeader>
					<DialogTitle>{t("updater.about")}</DialogTitle>
					<DialogDescription>RimeCut {state.currentVersion}</DialogDescription>
				</DialogHeader>
				<div className="space-y-3 p-6">
					<p role="status">
						{t(`updater.${state.phase}`)} {state.version}
					</p>
					{state.error && <p role="alert">{t("updater.update_failed")}</p>}
					<Button
						disabled={busy || state.phase === "unsupported"}
						onClick={() => void desktopUpdater.check()}
					>
						{t("updater.check")}
					</Button>
					{state.version && state.phase === "available" && (
						<Button
							data-testid="open-release-page"
							onClick={() => void desktopUpdater.openRelease()}
						>
							{t("updater.download")}
						</Button>
					)}
					<p>{t("updater.manual_install")}</p>
				</div>
			</DialogContent>
		</Dialog>
	);
}

export function UpdateIndicator() {
	const state = useDesktopUpdate();
	const t = useT("common");
	if (!state.version) return null;
	return (
		<button
			type="button"
			data-testid="update-indicator"
			className="text-primary"
			onClick={() => desktopUpdater.setAboutOpen(true)}
		>
			{t(`updater.${state.phase}`)} {state.version}
		</button>
	);
}
