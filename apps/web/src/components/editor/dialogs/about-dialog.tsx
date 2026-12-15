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
	const busy = ["checking", "downloading", "installing", "ready"].includes(
		state.phase,
	);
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
					{state.phase === "downloading" && state.progress && (
						<progress
							aria-label={t("updater.downloading")}
							value={state.progress.received}
							max={state.progress.total}
							className="w-full"
						/>
					)}
					<Button
						disabled={busy || state.phase === "unsupported"}
						onClick={() => void desktopUpdater.check()}
					>
						{t("updater.check")}
					</Button>
					{state.canInstall && state.phase === "available" && (
						<Button
							data-testid="download-update"
							onClick={() => void desktopUpdater.download()}
						>
							{t("updater.download_install")}
						</Button>
					)}
					{state.phase === "ready" && (
						<>
							<p>{t("updater.install_hint")}</p>
							<Button
								data-testid="install-update"
								onClick={() => void desktopUpdater.install()}
							>
								{t("updater.install")}
							</Button>
						</>
					)}
					{state.version &&
						!["checking", "downloading", "installing"].includes(
							state.phase,
						) && (
							<Button
								data-testid="open-release-page"
								onClick={() => void desktopUpdater.openRelease()}
							>
								{t("updater.download")}
							</Button>
						)}
					{!state.canInstall && <p>{t("updater.manual_install")}</p>}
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
