"use client";

import { useMapViewStore, type DopThreshold } from "../map-view-store";
import { useMapViewT } from "../use-map-view-t";

/**
 * Threshold picker for the PDOP (Positional Dilution of Precision)
 * filter. Same UI density as `BasemapPicker` — bare native `<select>`,
 * no design-system wrapper. `off` is the "trust the receiver, show
 * everything" mode we use in tests and screen recordings; every other
 * value is a numeric ceiling.
 *
 * The `off` sentinel is stored as the string literal `"off"` in
 * zustand because the union type has to include something outside the
 * numeric domain to be distinguishable from a valid `0` (which would
 * mean "drop every sample" and is never useful).
 */
export function DopPicker() {
	const t = useMapViewT();
	const maxDop = useMapViewStore((s) => s.maxDop);
	const setMaxDop = useMapViewStore((s) => s.setMaxDop);

	return (
		<select
			value={String(maxDop)}
			onChange={(e) => {
				const raw = e.target.value;
				// Widen the raw <select> string back into the store's
				// union. `2/5/10` are the only numeric options
				// offered; anything else falls through to the `off`
				// sentinel — a defensive default so a corrupted persist
				// blob doesn't crash the picker.
				const next: DopThreshold =
					raw === "auto"
						? "auto"
						: raw === "0.5"
							? 0.5
							: raw === "2"
								? 2
								: raw === "5"
									? 5
									: raw === "10"
										? 10
										: "off";
				setMaxDop(next);
			}}
			className="bg-background text-foreground border-input focus-visible:ring-ring rounded-sm border px-1.5 py-0.5 text-[10px] focus-visible:outline-none focus-visible:ring-1"
			aria-label={t("plugin.map-view.dop.aria_label")}
			title={t("plugin.map-view.dop.title")}
			data-testid="map-view-dop-picker"
		>
			<option value="auto">{t("plugin.map-view.dop.auto")}</option>
			<option value="0.5">{t("plugin.map-view.dop.le_0_5")}</option>
			<option value="2">{t("plugin.map-view.dop.le_2")}</option>
			<option value="5">{t("plugin.map-view.dop.le_5")}</option>
			<option value="10">{t("plugin.map-view.dop.le_10")}</option>
			<option value="off">{t("plugin.map-view.dop.off")}</option>
		</select>
	);
}
