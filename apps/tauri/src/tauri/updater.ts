import { getVersion } from "@tauri-apps/api/app";
import { Channel, invoke } from "@tauri-apps/api/core";
import { fetch } from "@tauri-apps/plugin-http";
import { open } from "@tauri-apps/plugin-shell";
import { desktopUpdater } from "@/lib/desktop-updater";
import type { UpdateProgress } from "@/lib/desktop-updater";
import { releaseOffer } from "@/lib/release-advisory";
import type { ReleaseAdvisoryConfig } from "@/lib/release-advisory";

export async function initializeDesktopUpdater() {
	const currentVersion = await getVersion();
	desktopUpdater.setCurrentVersion(currentVersion);
	const config = await invoke<ReleaseAdvisoryConfig | null>(
		"desktop_release_advisory",
	);
	if (!config) return;
	desktopUpdater.configure({
		currentVersion,
		async check() {
			const response = await fetch(config.endpoint, {
				signal: AbortSignal.timeout(10000),
				headers: { Accept: "application/json" },
			});
			if (!response.ok) throw new Error("release check failed");
			const offer = releaseOffer(await response.json(), config, currentVersion);
			return offer
				? {
						version: offer.version,
						openRelease: () => open(offer.url),
						installer: offer.canInstall
							? {
									async download(onProgress) {
										const progress = new Channel<UpdateProgress>();
										progress.onmessage = onProgress;
										await invoke("desktop_download_update", {
											version: offer.version,
											progress,
										});
									},
									async install() {
										const { EditorCore } = await import("@/core");
										const editor = EditorCore.getInstance();
										if (
											editor.project.getIsLoading() ||
											editor.project.getMigrationState().isMigrating
										) {
											throw new Error("Project is still loading");
										}
										await editor.save.flush();
										await invoke("desktop_install_update", {
											version: offer.version,
										});
									},
								}
							: undefined,
					}
				: null;
		},
	});
	desktopUpdater.start();
}
