import { GAUGE_CATALOG } from "@/lib/gauge/gauge-catalog";
import type { StickerItem, StickerProvider } from "@/lib/stickers/types";

/**
 * Exposes the gauge catalog through the sticker provider contract so
 * the Gauges category participates in the All view (browse/search)
 * exactly like Flags and Shapes. Item ids carry the `gauges:` provider
 * prefix; consumers read metadata.gaugeId for element creation.
 */
const GAUGE_NAMES: Record<string, string> = {
	"gauge-speed": "Speed gauge",
	"gauge-compass": "Compass",
	"gauge-grade": "Grade bar",
	"metric-big": "Big value",
	"motion-attitude": "Motion attitude",
	"motion-relative": "Motion relative to stabilization",
};

function gaugeItems(): StickerItem[] {
	return Object.values(GAUGE_CATALOG).map((definition) => ({
		id: `gauges:${definition.id}`,
		provider: "gauges",
		name: GAUGE_NAMES[definition.id] ?? definition.id,
		previewUrl: definition.thumb,
		metadata: {
			gaugeId: definition.id,
			labelKey: definition.labelKey,
			size: definition.size,
		},
	}));
}

export const gaugesProvider: StickerProvider = {
	id: "gauges",
	async search({ query, options }) {
		const needle = query.trim().toLowerCase();
		const items = gaugeItems().filter((item) =>
			item.name.toLowerCase().includes(needle),
		);
		const limit = options?.limit ?? items.length;
		return {
			items: items.slice(0, limit),
			total: items.length,
			hasMore: items.length > limit,
		};
	},
	async browse({ options } = {}) {
		const items = gaugeItems();
		const limit = options?.limit ?? items.length;
		return {
			sections: [
				{
					id: "gauges",
					title: "Gauges",
					items: items.slice(0, limit),
					hasMore: items.length > limit,
					layout: "grid",
				},
			],
		};
	},
	resolveUrl({
		stickerId,
	}: {
		stickerId: string;
		options?: { width?: number; height?: number };
	}): string {
		const gaugeId = stickerId.split(":")[1] ?? stickerId;
		return GAUGE_CATALOG[gaugeId]?.thumb ?? "";
	},
};
