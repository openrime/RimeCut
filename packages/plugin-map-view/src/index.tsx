import { Map as MapIcon } from "lucide-react";
import type { AnyInjectionHandler, RimeCutFeatureModule } from "@rimecut/api";
import { detectGpsTrack } from "./detection";
import { getMapBadge } from "./map-badge";
import { MediaTabSection } from "./media-tab-section";
import type { GpsMetadata } from "./types";

const mapViewFeature: RimeCutFeatureModule = {
	id: "map-view",
	name: "Map View",
	i18n: {
		namespace: "plugin.map-view",
		messages: {
			de: {
				"tab.label": "Karte",
			},
			en: {
				"tab.label": "Map",
			},
			es: {
				"tab.label": "Mapa",
			},
			fr: {
				"tab.label": "Carte",
			},
			it: {
				"tab.label": "Mappa",
			},
			ja: {
				"tab.label": "マップ",
			},
			nl: {
				"tab.label": "Kaart",
			},
			"zh-CN": {
				"tab.label": "地图",
			},
			"zh-TW": {
				"tab.label": "地圖",
			},
		},
	},

	getHandlers(): readonly AnyInjectionHandler[] {
		return [
			{
				featureId: "map-view",
				point: "media.probe",
				async handle(ctx) {
					const gps = await detectGpsTrack({
						id: ctx.id,
						width: ctx.width,
						height: ctx.height,
						duration: ctx.duration,
						mediaType: ctx.mediaType,
						file: ctx.source.kind === "file" ? ctx.source.file : undefined,
					});
					return gps ? { gps } : {};
				},
			},
			{
				featureId: "map-view",
				point: "ui.assetBadges",
				handle: (asset) => getMapBadge(asset),
			},
			{
				featureId: "map-view",
				point: "ui.propertyTabs",
				handle: (ctx) => {
					if (ctx.elementType !== "video" || ctx.layout === "mobile") return [];
					const gps = ctx.mediaAsset?.gps as GpsMetadata | undefined;
					if (!gps?.hasGps) return [];
					return [
						{
							id: "map",
							label: "plugin.map-view.tab.label",
							icon: <MapIcon size={16} />,
							content: () => (
								<div className="flex h-full min-h-0 flex-col p-3">
									<MediaTabSection
										ctx={ctx}
										key={String(ctx.mediaAsset?.id ?? ctx.element.id)}
									/>
								</div>
							),
						},
					];
				},
			},
		];
	},
};

export const mapViewFeatureModule = mapViewFeature;
export default mapViewFeature;
