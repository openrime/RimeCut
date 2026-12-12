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
	const busy = ["checking", "downloading", "installing"].includes(state.phase);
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
					{state.phase === "downloading" && (
						<>
							<progress
								aria-label={t("updater.downloading")}
								className="w-full"
								value={state.total ? state.received : undefined}
								max={state.total || undefined}
							/>
							<p>
								{(state.received / 1048576).toFixed(1)} MiB
								{state.total
									? ` / ${(state.total / 1048576).toFixed(1)} MiB`
									: ""}
							</p>
						</>
					)}
					{state.error && <p role="alert">{t("updater.update_failed")}</p>}
					<Button
						disabled={
							busy || state.phase === "unsupported" || state.phase === "ready"
						}
						onClick={() => void desktopUpdater.check()}
					>
						{t("updater.check")}
					</Button>
					{state.version && ["available", "error"].includes(state.phase) && (
						<Button onClick={() => void desktopUpdater.download()}>
							{t("updater.download")}
						</Button>
					)}
					{state.phase === "ready" && (
						<>
							<p>{t("updater.save_before_install")}</p>
							<Button onClick={() => void desktopUpdater.install()}>
								{t("updater.install")}
							</Button>
						</>
					)}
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
