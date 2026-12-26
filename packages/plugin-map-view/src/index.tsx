import { Map as MapIcon } from "lucide-react";
import type { AnyInjectionHandler, RimeCutFeatureModule } from "@rimecut/api";
import { detectGpsTrack } from "./detection";
import mapViewMessagesDe from "./i18n/de.json";
import mapViewMessagesEn from "./i18n/en.json";
import mapViewMessagesEs from "./i18n/es.json";
import mapViewMessagesFr from "./i18n/fr.json";
import mapViewMessagesIt from "./i18n/it.json";
import mapViewMessagesJa from "./i18n/ja.json";
import mapViewMessagesNl from "./i18n/nl.json";
import mapViewMessagesZhCN from "./i18n/zh-CN.json";
import mapViewMessagesZhTW from "./i18n/zh-TW.json";
import { getMapBadge } from "./map-badge";
import { MediaTabSection } from "./media-tab-section";
import type { GpsMetadata } from "./types";

const mapViewFeature: RimeCutFeatureModule = {
	id: "map-view",
	name: "Map View",
	i18n: {
		namespace: "plugin.map-view",
		messages: {
			de: mapViewMessagesDe,
			en: mapViewMessagesEn,
			es: mapViewMessagesEs,
			fr: mapViewMessagesFr,
			it: mapViewMessagesIt,
			ja: mapViewMessagesJa,
			nl: mapViewMessagesNl,
			"zh-CN": mapViewMessagesZhCN,
			"zh-TW": mapViewMessagesZhTW,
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
