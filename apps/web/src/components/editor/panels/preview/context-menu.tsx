"use client";

import { useSyncExternalStore } from "react";
import {
	ContextMenuCheckboxItem,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuSeparator,
} from "@/components/ui/context-menu";
import { usePreviewViewport } from "@/components/editor/panels/preview/preview-viewport";
import { useEditor } from "@/hooks/use-editor";
import { useT } from "@/lib/i18n";
import { usePreviewStore } from "@/stores/preview-store";
import { toast } from "sonner";

type LineComparisonDebug = {
	isEnabled(): boolean;
	setEnabled(enabled: boolean): void;
};

const LINE_COMPARISON_CHANGE = "rimecut:line-comparison-debug-change";
const lineComparisonDebug = () =>
	(globalThis as { rimecutLineComparisonDebug?: LineComparisonDebug })
		.rimecutLineComparisonDebug;

function subscribeLineComparison(listener: () => void) {
	window.addEventListener(LINE_COMPARISON_CHANGE, listener);
	return () => window.removeEventListener(LINE_COMPARISON_CHANGE, listener);
}

export function PreviewContextMenu({
	onToggleFullscreen,
	containerRef,
}: {
	onToggleFullscreen: () => void;
	containerRef: React.RefObject<HTMLElement | null>;
}) {
	const t = useT("editor.panels");
	const editor = useEditor();
	const viewport = usePreviewViewport();
	const { overlays, setOverlayVisibility } = usePreviewStore();
	const lineComparisonEnabled = useSyncExternalStore(
		subscribeLineComparison,
		() => lineComparisonDebug()?.isEnabled(),
		() => undefined,
	);

	const handleCopySnapshot = async () => {
		const result = await editor.renderer.copySnapshot();

		if (!result.success) {
			toast.error(t("preview.context_menu.copy_snapshot_failed"), {
				description: result.error ?? t("preview.context_menu.try_again"),
			});
			return;
		}
	};

	const handleSaveSnapshot = async () => {
		const result = await editor.renderer.saveSnapshot();

		if (!result.success) {
			toast.error(t("preview.context_menu.save_snapshot_failed"), {
				description: result.error ?? t("preview.context_menu.try_again"),
			});
			return;
		}
	};

	return (
		<ContextMenuContent className="w-56" container={containerRef.current}>
			<ContextMenuItem onClick={viewport.fitToScreen} inset>
				{t("preview.context_menu.fit_to_screen")}
			</ContextMenuItem>
			<ContextMenuSeparator />
			<ContextMenuItem onClick={onToggleFullscreen} inset>
				{t("preview.context_menu.fullscreen")}
			</ContextMenuItem>
			<ContextMenuItem onClick={handleSaveSnapshot} inset>
				{t("preview.context_menu.save_snapshot")}
			</ContextMenuItem>
			<ContextMenuItem onClick={handleCopySnapshot} inset>
				{t("preview.context_menu.copy_snapshot")}
			</ContextMenuItem>
			<ContextMenuSeparator />
			<ContextMenuCheckboxItem
				checked={overlays.bookmarks}
				onCheckedChange={(checked) =>
					setOverlayVisibility({ overlay: "bookmarks", isVisible: !!checked })
				}
			>
				{t("preview.context_menu.show_bookmark_notes")}
			</ContextMenuCheckboxItem>
			<ContextMenuCheckboxItem
				checked={overlays.temporalEmaTelemetry}
				onCheckedChange={(checked) =>
					setOverlayVisibility({
						overlay: "temporalEmaTelemetry",
						isVisible: !!checked,
					})
				}
			>
				{t("preview.context_menu.show_stitch_telemetry")}
			</ContextMenuCheckboxItem>
			{lineComparisonEnabled !== undefined && (
				<ContextMenuCheckboxItem
					checked={lineComparisonEnabled}
					onCheckedChange={(checked) =>
						lineComparisonDebug()?.setEnabled(checked === true)
					}
				>
					{t("preview.context_menu.debug_line_comparison")}
				</ContextMenuCheckboxItem>
			)}
		</ContextMenuContent>
	);
}
