import type { AnyInjectionHandler, RimeCutFeatureModule } from "@rimecut/api";
import { trackingElementParams } from "./params";
import { buildTrackingTab } from "./tracking-tab";
import trackingMessagesEn from "./i18n/en.json";
import trackingMessagesZhCN from "./i18n/zh-CN.json";
import trackingMessagesZhTW from "./i18n/zh-TW.json";
import trackingMessagesJa from "./i18n/ja.json";
import trackingMessagesEs from "./i18n/es.json";
import trackingMessagesDe from "./i18n/de.json";
import trackingMessagesFr from "./i18n/fr.json";
import trackingMessagesIt from "./i18n/it.json";
import trackingMessagesNl from "./i18n/nl.json";
import { loadTrackingWasm, setTrackingWasmAssetService } from "./wasm-runtime";

const trackingFeature: RimeCutFeatureModule = {
	id: "tracking",
	name: "Motion Tracking",
	init(services) {
		setTrackingWasmAssetService(services.assets);
	},
	getProviders() {
		return [];
	},
	provideWasmModule() {
		return loadTrackingWasm();
	},

	i18n: {
		namespace: "plugin.tracking",
		messages: {
			en: trackingMessagesEn,
			"zh-CN": trackingMessagesZhCN,
			"zh-TW": trackingMessagesZhTW,
			ja: trackingMessagesJa,
			es: trackingMessagesEs,
			de: trackingMessagesDe,
			fr: trackingMessagesFr,
			it: trackingMessagesIt,
			nl: trackingMessagesNl,
		},
	},

	getHandlers(): readonly AnyInjectionHandler[] {
		return [
			{
				featureId: "tracking",
				point: "media.probe",
				handle: (ctx) =>
					ctx.mediaType === "video" && ctx.duration > 0
						? { tracking: { trackingSupported: true } }
						: {},
			},
			{
				featureId: "tracking",
				point: "clip.params",
				handle: (ctx) =>
					ctx.elementType === "video" ? trackingElementParams : [],
			},
			{
				featureId: "tracking",
				point: "ui.propertyTabs",
				handle: (ctx) =>
					ctx.elementType === "video" ? [buildTrackingTab(ctx)] : [],
			},
			{
				featureId: "tracking",
				point: "render.frame",
				handle: () => ({}),
			},
		];
	},
};

export type {
	TrackerInit,
	TrackerProvider,
	TrackerSeed,
	TrackerUpdate,
	TrackingBBox,
	TrackingDetection,
	TrackingDetectorInit,
	TrackingDetectorProvider,
	TrackingDetectResult,
	TrackingFrameInput,
	TrackingPoint,
} from "@rimecut/tracking-contract";

export {
	createTrackingMethodFromProvider,
	getTrackingCapabilityMenuOptions,
	resolveTrackingProvider,
} from "./capability-method";
export const trackingFeatureModule = trackingFeature;
export default trackingFeature;
