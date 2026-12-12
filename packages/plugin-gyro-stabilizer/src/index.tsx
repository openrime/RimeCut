import type {
	AnyInjectionHandler,
	CapabilityProvider,
	RimeCutFeatureModule,
} from "@rimecut/api";
import { detectGyroTrack } from "./detection";
import { getStabilizerBadge } from "./stabilizer-badge";
import { buildStabilizationParams } from "./params";
import { buildStabilizationPass } from "./scene";
import {
	STABILIZER_SHADER_ID,
	STABILIZER_WGSL_SOURCE,
} from "./stabilizer-shader";
import { stabilizerTab } from "./stabilizer-tab";
import { createGyroStabilizerSkill } from "./skill";
import { releaseAllGyroSessions } from "./pose-sessions";
import { stabilizerService } from "./stabilizer-service";
import { setGyroFeatureServices } from "./runtime-services";
import { setActiveGyroMethodCatalog } from "./method-catalog";
import gyroMessagesEn from "./i18n/en.json";
import gyroMessagesZhCN from "./i18n/zh-CN.json";
import gyroMessagesZhTW from "./i18n/zh-TW.json";
import gyroMessagesJa from "./i18n/ja.json";
import gyroMessagesEs from "./i18n/es.json";
import gyroMessagesDe from "./i18n/de.json";
import gyroMessagesFr from "./i18n/fr.json";
import gyroMessagesIt from "./i18n/it.json";
import gyroMessagesNl from "./i18n/nl.json";

const gyroStabilizerFeature: RimeCutFeatureModule = {
	id: "gyro-stabilizer",
	name: "Gyro Stabilizer",

	i18n: {
		namespace: "plugin.gyro-stabilizer",
		messages: {
			en: gyroMessagesEn,
			"zh-CN": gyroMessagesZhCN,
			"zh-TW": gyroMessagesZhTW,
			ja: gyroMessagesJa,
			es: gyroMessagesEs,
			de: gyroMessagesDe,
			fr: gyroMessagesFr,
			it: gyroMessagesIt,
			nl: gyroMessagesNl,
		},
	},

	init: setGyroFeatureServices,
	getProviders: () => [
		{
			providerId: "org.rimecut.gyro-stabilizer",
			capability: "feature.video.stabilization/v1",
			implementation: stabilizerService,
			source: "manifest",
		} as CapabilityProvider,
	],

	getHandlers(): readonly AnyInjectionHandler[] {
		return [
			{
				featureId: "gyro-stabilizer",
				point: "media.probe",
				async handle(ctx) {
					const gyro = await detectGyroTrack({
						id: ctx.id,
						width: ctx.width,
						height: ctx.height,
						duration: ctx.duration,
						mediaType: ctx.mediaType,
						file: ctx.source.kind === "file" ? ctx.source.file : undefined,
					});
					return gyro ? { gyro } : {};
				},
			},
			{
				featureId: "gyro-stabilizer",
				point: "ui.assetBadges",
				handle: (asset) => getStabilizerBadge(asset),
			},
			{
				featureId: "gyro-stabilizer",
				point: "render.frame",
				handle: (ctx) => buildStabilizationPass(ctx),
			},
			{
				featureId: "gyro-stabilizer",
				point: "render.shaderRegister",
				handle: () => [
					{
						id: STABILIZER_SHADER_ID,
						wgslSource: STABILIZER_WGSL_SOURCE,
						requiresStorage: true,
					},
				],
			},
			{
				featureId: "gyro-stabilizer",
				point: "clip.params",
				handle: (ctx) =>
					ctx.elementType === "video" ? buildStabilizationParams() : [],
			},
			{
				featureId: "gyro-stabilizer",
				point: "ui.propertyTabs",
				handle: (ctx) => (ctx.mediaAsset?.gyro ? [stabilizerTab(ctx)] : []),
			},
			{
				featureId: "gyro-stabilizer",
				point: "ai.skills",
				handle: () => [createGyroStabilizerSkill()],
			},
		];
	},

	dispose() {
		setActiveGyroMethodCatalog(null);
		releaseAllGyroSessions();
	},
};

export type {
	GyroFilterOptions,
	GyroFilterProvider,
	GyroFusionInput,
	GyroFusionOptions,
	GyroFusionProvider,
} from "@rimecut/gyro-contract";

export const gyroStabilizerFeatureModule = gyroStabilizerFeature;
export default gyroStabilizerFeature;
