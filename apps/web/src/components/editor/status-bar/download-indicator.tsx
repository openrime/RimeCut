"use client";

import { useDownloadTracker } from "@/stores/download-tracker";
import { Spinner } from "@/components/ui/spinner";
import { useT } from "@/lib/i18n";

/**
 * Left half of the editor status bar: live "downloading …" chip for any
 * in-flight background download tracked by `useDownloadTracker`.
 *
 * Renders `null` when idle so the left half stays visually empty
 * (matches the design doc — the log-line surface is Phase 2 and this
 * indicator is Phase 1.5).
 */
export function DownloadIndicator() {
	const downloads = useDownloadTracker((s) => s.downloads);
	const t = useT("editor");

	if (downloads.length === 0) return null;

	const [first, ...rest] = downloads;
	const suffix =
		rest.length > 0
			? ` ${t("status_bar.download.more", { count: rest.length })}`
			: "";

	return (
		<div
			className="text-muted-foreground flex min-w-0 items-center gap-2"
			// `min-w-0` on the parent already handles truncation; keep the
			// aria-live polite so screen readers get the state change but
			// aren't spammed on every re-render.
			aria-live="polite"
		>
			<Spinner className="size-3 shrink-0" />
			<span className="truncate" title={first.label}>
				{t("status_bar.download.active", { label: first.label })}
				{suffix}
			</span>
		</div>
	);
}
