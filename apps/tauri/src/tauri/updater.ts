import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { desktopUpdater } from "@/lib/desktop-updater";

export async function initializeDesktopUpdater() {
	desktopUpdater.setCurrentVersion(await getVersion());
	if (!(await invoke<boolean>("desktop_updates_enabled"))) return;
	const { check } = await import("@tauri-apps/plugin-updater");
	desktopUpdater.configure({
		currentVersion: await getVersion(),
		async check() {
			const update = await check({ timeout: 15000 });
			if (!update) return null;
			return {
				version: update.version,
				close: () => update.close(),
				async download(progress) {
					let received = 0;
					let total: number | undefined;
					await update.download(
						(event) => {
							if (event.event === "Started") total = event.data.contentLength;
							if (event.event === "Progress")
								received += event.data.chunkLength;
							progress(received, total);
						},
						{ timeout: 600000 },
					);
				},
				async install() {
					await update.install();
					await invoke("plugin:process|restart");
				},
			};
		},
	});
	desktopUpdater.start();
}
