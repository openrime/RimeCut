"use client";

import { useMapViewStore } from "../map-view-store";
import { useMapViewT } from "../use-map-view-t";

/**
 * Compact toggle for the camera-heading overlay. Same rationale as
 * `BasemapPicker` for using a bare native `<input type=checkbox>` —
 * no host-context dependency, zero design-system coupling for a
 * three-word toolbar control.
 */
export function HeadingToggle() {
	const t = useMapViewT();
	const showHeading = useMapViewStore((s) => s.showHeading);
	const setShowHeading = useMapViewStore((s) => s.setShowHeading);

	return (
		<label
			className="text-muted-foreground hover:text-foreground flex select-none items-center gap-1 text-[10px]"
			title={t("plugin.map-view.heading.toggle_title")}
		>
			<input
				type="checkbox"
				checked={showHeading}
				onChange={(e) => setShowHeading(e.target.checked)}
				className="h-3 w-3 cursor-pointer"
				data-testid="map-view-heading-toggle"
			/>
			<span>{t("plugin.map-view.heading.label")}</span>
		</label>
	);
}
