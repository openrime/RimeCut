import { toast } from "sonner";
import { getT } from "@/lib/i18n";

export interface MediaUploadToastResult {
	uploadedCount: number;
	assetNames?: string[];
}

function waitForNextPaint(): Promise<void> {
	return new Promise((resolve) => {
		let frameId = 0;
		const finish = () => {
			clearTimeout(timeoutId);
			cancelAnimationFrame(frameId);
			resolve();
		};
		// Hidden WebViews can suspend animation frames indefinitely.
		const timeoutId = setTimeout(finish, 100);
		frameId = requestAnimationFrame(() => {
			frameId = requestAnimationFrame(finish);
		});
	});
}

export async function showMediaUploadToast<T extends MediaUploadToastResult>({
	filesCount,
	promise,
}: {
	filesCount: number;
	promise: Promise<T> | (() => Promise<T>);
}) {
	const t = getT();
	const run = typeof promise === "function" ? promise : () => promise;
	const toastPromise = toast.promise(
		async () => {
			await waitForNextPaint();
			return run();
		},
		{
			loading: t("editor.panels.assets.upload.uploading", {
				count: filesCount,
			}),
			success: ({ uploadedCount, assetNames }) => {
				if (uploadedCount === 1) {
					const assetName = assetNames?.[0];
					return assetName
						? t("editor.panels.assets.upload.uploaded_named", {
								label: assetName,
							})
						: t("editor.panels.assets.upload.uploaded_count", {
								count: uploadedCount,
							});
				}

				if (uploadedCount > 1) {
					return t("editor.panels.assets.upload.uploaded_count", {
						count: uploadedCount,
					});
				}

				return t("editor.panels.assets.upload.uploaded_none");
			},
			error: t("editor.panels.assets.upload.failed", {
				count: filesCount,
			}),
		},
	);

	return toastPromise.unwrap();
}
