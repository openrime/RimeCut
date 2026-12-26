import type { ReactNode } from "react";
import type {
	EffectElement,
	GaugeElement,
	GraphicElement,
	ImageElement,
	MaskableElement,
	RetimableElement,
	StickerElement,
	TextElement,
	VisualElement,
	VideoElement,
	AudioElement,
	TimelineElement,
	TemplateClipElement,
	TScene,
} from "@/lib/timeline";
import type { MediaAsset } from "@/lib/media/types";
import { isTemplateScene } from "@/lib/templates/scene-identity";
import { HugeiconsIcon } from "@hugeicons/react";
import {
	TextFontIcon,
	ArrowExpandIcon,
	RainDropIcon,
	MusicNote03Icon,
	MagicWand05Icon,
	DashboardSpeed02Icon,
	ColorsIcon,
	Motion01Icon,
	Image02Icon,
	LayoutGridIcon,
} from "@hugeicons/core-free-icons";
import { ElementParamsTab } from "./components/element-params-tab";
import { ClipEffectsTab, StandaloneEffectTab } from "./tabs/effects-tab";
import { MasksTab } from "./tabs/masks-tab";
import { SpeedTab } from "./tabs/speed-tab";
import { GraphicTab } from "./tabs/graphic-tab";
import { TextAnimationTab } from "./tabs/text-animation-tab";
import { MediaTab } from "./tabs/media-tab";
import { TemplateClipTab } from "./tabs/template-clip-tab";
import { TemplateSceneMediaTab } from "./tabs/scene-media-replace-tab";
import { OcShapesIcon } from "@/components/icons";
import { buildGaugeDataTab } from "./gauge-data-tab";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { getPropertySourceTime } from "@/lib/plugins/property-source-time";

export type TabContentProps = {
	trackId: string;
};

export type PropertiesTabDef = {
	id: string;
	label: string;
	icon: ReactNode;
	content: (props: TabContentProps) => ReactNode;
};

export type ElementPropertiesConfig = {
	defaultTab: string;
	tabs: PropertiesTabDef[];
};

const TRANSFORM_PARAM_KEYS = [
	"transform.positionX",
	"transform.positionY",
	"transform.scaleX",
	"transform.scaleY",
	"transform.rotate",
] as const;

const BLENDING_PARAM_KEYS = ["opacity", "blendMode"] as const;

const AUDIO_PARAM_KEYS = ["volume", "muted"] as const;

const TEXT_PARAM_KEYS = [
	"content",
	"fontFamily",
	"fontSize",
	"color",
	"textAlign",
	"fontWeight",
	"fontStyle",
	"textDecoration",
	"letterSpacing",
	"lineHeight",
	"background.enabled",
	"background.color",
	"background.paddingX",
	"background.paddingY",
	"background.offsetX",
	"background.offsetY",
	"background.cornerRadius",
] as const;

function buildTransformTab({
	element,
}: {
	element: VisualElement;
}): PropertiesTabDef {
	return {
		id: "transform",
		label: "editor.panels.properties.tab.transform",
		icon: <HugeiconsIcon icon={ArrowExpandIcon} size={16} />,
		content: ({ trackId }) => (
			<ElementParamsTab
				element={element}
				trackId={trackId}
				paramKeys={TRANSFORM_PARAM_KEYS}
				sectionKey="transform"
			/>
		),
	};
}

function buildBlendingTab({
	element,
}: {
	element: VisualElement;
}): PropertiesTabDef {
	return {
		id: "blending",
		label: "editor.panels.properties.tab.blending",
		icon: <HugeiconsIcon icon={RainDropIcon} size={16} />,
		content: ({ trackId }) => (
			<ElementParamsTab
				element={element}
				trackId={trackId}
				paramKeys={BLENDING_PARAM_KEYS}
				sectionKey="blending"
			/>
		),
	};
}

function buildAudioTab({
	element,
}: {
	element: AudioElement | VideoElement;
}): PropertiesTabDef {
	return {
		id: "audio",
		label: "editor.panels.properties.tab.audio",
		icon: <HugeiconsIcon icon={MusicNote03Icon} size={16} />,
		content: ({ trackId }) => (
			<ElementParamsTab
				element={element}
				trackId={trackId}
				paramKeys={AUDIO_PARAM_KEYS}
				sectionKey="audio"
			/>
		),
	};
}

function buildSpeedTab({
	element,
}: {
	element: RetimableElement;
}): PropertiesTabDef {
	return {
		id: "speed",
		label: "editor.panels.properties.tab.speed",
		icon: <HugeiconsIcon icon={DashboardSpeed02Icon} size={16} />,
		content: ({ trackId }) => <SpeedTab element={element} trackId={trackId} />,
	};
}

function buildMasksTab({
	element,
}: {
	element: MaskableElement;
}): PropertiesTabDef {
	return {
		id: "masks",
		label: "editor.panels.properties.tab.masks",
		icon: <OcShapesIcon size={16} />,
		content: ({ trackId }) => <MasksTab element={element} trackId={trackId} />,
	};
}

const EFFECTS_TAB_EXCLUDED_TYPES: Record<string, true> = {
	// LUTs live in their own tab.
	"effect-lut": true,
};

function buildClipEffectsTab({
	element,
}: {
	element: VisualElement;
}): PropertiesTabDef | null {
	const hasEffects = element.effects?.some(
		(e) => !EFFECTS_TAB_EXCLUDED_TYPES[e.type],
	);
	if (!hasEffects) return null;

	return {
		id: "effects",
		label: "editor.panels.properties.tab.effects",
		icon: <HugeiconsIcon icon={MagicWand05Icon} size={16} />,
		content: ({ trackId }) => (
			<ClipEffectsTab
				element={element}
				trackId={trackId}
				filter={(e) => !EFFECTS_TAB_EXCLUDED_TYPES[e.type]}
				titleKey="properties.tab.effects"
			/>
		),
	};
}

function buildLutTab({
	element,
}: {
	element: VisualElement;
}): PropertiesTabDef | null {
	const hasLuts = element.effects?.some((e) => e.type === "effect-lut");
	if (!hasLuts) return null;

	return {
		id: "lut",
		label: "editor.panels.properties.tab.lut",
		icon: <HugeiconsIcon icon={ColorsIcon} size={16} />,
		content: ({ trackId }) => (
			<ClipEffectsTab
				element={element}
				trackId={trackId}
				filter={(e) => e.type === "effect-lut"}
				titleKey="properties.tab.lut"
				emptyTextKey="properties.effects.no_luts"
			/>
		),
	};
}

function buildTextTab({ element }: { element: TextElement }): PropertiesTabDef {
	return {
		id: "text",
		label: "editor.panels.properties.tab.text",
		icon: <HugeiconsIcon icon={TextFontIcon} size={16} />,
		content: ({ trackId }) => (
			<ElementParamsTab
				element={element}
				trackId={trackId}
				paramKeys={TEXT_PARAM_KEYS}
				sectionKey="text"
			/>
		),
	};
}

function buildTextAnimationTab({
	element,
}: {
	element: TextElement;
}): PropertiesTabDef {
	return {
		id: "text-animation",
		label: "editor.panels.properties.tab.text_animation",
		icon: <HugeiconsIcon icon={Motion01Icon} size={16} />,
		content: ({ trackId }) => (
			<TextAnimationTab element={element} trackId={trackId} />
		),
	};
}

function buildMediaTab({
	element,
}: {
	element: VideoElement | ImageElement;
}): PropertiesTabDef {
	return {
		id: "media",
		label: "editor.panels.properties.tab.media",
		icon: <HugeiconsIcon icon={Image02Icon} size={16} />,
		content: ({ trackId }) => <MediaTab element={element} trackId={trackId} />,
	};
}

function buildGraphicTab({
	element,
}: {
	element: GraphicElement;
}): PropertiesTabDef {
	return {
		id: "graphic",
		label: "editor.panels.properties.tab.graphic",
		icon: <OcShapesIcon size={16} />,
		content: ({ trackId }) => (
			<GraphicTab element={element} trackId={trackId} />
		),
	};
}

function buildStandaloneEffectTab({
	element,
}: {
	element: EffectElement;
}): PropertiesTabDef {
	return {
		id: "effects",
		label: "editor.panels.properties.tab.effects",
		icon: <HugeiconsIcon icon={MagicWand05Icon} size={16} />,
		content: ({ trackId }) => (
			<StandaloneEffectTab element={element} trackId={trackId} />
		),
	};
}

function getTextConfig({
	element,
}: {
	element: TextElement;
}): ElementPropertiesConfig {
	return {
		defaultTab: "text",
		tabs: [
			buildTextTab({ element }),
			buildTextAnimationTab({ element }),
			buildTransformTab({ element }),
			buildBlendingTab({ element }),
			buildClipEffectsTab({ element }),
			buildLutTab({ element }),
		].filter((tab): tab is PropertiesTabDef => tab !== null),
	};
}

function buildTemplateSceneMediaTab(): PropertiesTabDef {
	return {
		id: "media",
		label: "editor.panels.properties.tab.media",
		icon: <HugeiconsIcon icon={Image02Icon} size={16} />,
		content: () => <TemplateSceneMediaTab />,
	};
}

function getVideoConfig({
	element,
	mediaAsset,
	layout,
}: {
	element: VideoElement;
	mediaAsset: MediaAsset | undefined;
	layout: "desktop" | "mobile";
}): ElementPropertiesConfig {
	const showAudioTab = mediaAsset?.hasAudio !== false;
	const pluginTabs = injectionDispatcher
		.dispatch("ui.propertyTabs", {
			elementType: "video",
			layout,
			element,
			mediaAsset: mediaAsset as Record<string, unknown> | undefined,
			sourceTimeAtTimeline: (timelineTime) =>
				getPropertySourceTime(element, timelineTime),
		})
		.flatMap((tabs) => [...tabs]);
	return {
		defaultTab: pluginTabs.some((tab) => tab.id === "panorama")
			? "panorama"
			: "media",
		tabs: [
			buildMediaTab({ element }),
			buildTransformTab({ element }),
			...pluginTabs,
			...(showAudioTab ? [buildAudioTab({ element })] : []),
			buildSpeedTab({ element }),
			buildBlendingTab({ element }),
			buildMasksTab({ element }),
			buildClipEffectsTab({ element }),
			buildLutTab({ element }),
		].filter((tab): tab is PropertiesTabDef => tab !== null),
	};
}

function getImageConfig({
	element,
}: {
	element: ImageElement;
}): ElementPropertiesConfig {
	return {
		defaultTab: "media",
		tabs: [
			buildMediaTab({ element }),
			buildTransformTab({ element }),
			buildBlendingTab({ element }),
			buildMasksTab({ element }),
			buildClipEffectsTab({ element }),
			buildLutTab({ element }),
		].filter((tab): tab is PropertiesTabDef => tab !== null),
	};
}

function getStickerConfig({
	element,
}: {
	element: StickerElement;
}): ElementPropertiesConfig {
	return {
		defaultTab: "transform",
		tabs: [
			buildTransformTab({ element }),
			buildBlendingTab({ element }),
			buildClipEffectsTab({ element }),
			buildLutTab({ element }),
		].filter((tab): tab is PropertiesTabDef => tab !== null),
	};
}

function getGaugeConfig({
	element,
}: {
	element: GaugeElement;
}): ElementPropertiesConfig {
	return {
		defaultTab: "transform",
		tabs: [
			buildTransformTab({ element }),
			buildBlendingTab({ element }),
			buildClipEffectsTab({ element }),
			buildLutTab({ element }),
			buildGaugeDataTab({ element }),
		].filter((tab): tab is PropertiesTabDef => tab !== null),
	};
}

function getGraphicConfig({
	element,
}: {
	element: GraphicElement;
}): ElementPropertiesConfig {
	return {
		defaultTab: "graphic",
		tabs: [
			buildGraphicTab({ element }),
			buildTransformTab({ element }),
			buildBlendingTab({ element }),
			buildMasksTab({ element }),
			buildClipEffectsTab({ element }),
			buildLutTab({ element }),
		].filter((tab): tab is PropertiesTabDef => tab !== null),
	};
}

function getAudioConfig({
	element,
}: {
	element: AudioElement;
}): ElementPropertiesConfig {
	return {
		defaultTab: "audio",
		tabs: [buildAudioTab({ element }), buildSpeedTab({ element })],
	};
}

function getEffectConfig({
	element,
}: {
	element: EffectElement;
}): ElementPropertiesConfig {
	return {
		defaultTab: "effects",
		tabs: [buildStandaloneEffectTab({ element }), buildMasksTab({ element })],
	};
}

export function getPropertiesConfig({
	element,
	mediaAssets,
	activeScene,
	layout = "desktop",
}: {
	element: TimelineElement;
	mediaAssets: MediaAsset[];
	activeScene?: TScene | null;
	layout?: "desktop" | "mobile";
}): ElementPropertiesConfig | null {
	const templateMediaTab = isTemplateScene(activeScene)
		? buildTemplateSceneMediaTab()
		: null;

	switch (element.type) {
		case "text": {
			const config = getTextConfig({ element });
			if (templateMediaTab) config.tabs.push(templateMediaTab);
			return config;
		}
		case "video": {
			const mediaAsset = mediaAssets.find((a) => a.id === element.mediaId);
			return getVideoConfig({ element, mediaAsset, layout });
		}
		case "image":
			return getImageConfig({ element });
		case "sticker": {
			const config = getStickerConfig({ element });
			if (templateMediaTab) config.tabs.push(templateMediaTab);
			return config;
		}

		case "gauge": {
			const config = getGaugeConfig({ element });
			if (templateMediaTab) config.tabs.push(templateMediaTab);
			return config;
		}
		case "graphic": {
			const config = getGraphicConfig({ element });
			if (templateMediaTab) config.tabs.push(templateMediaTab);
			return config;
		}
		case "audio":
			return getAudioConfig({ element });
		case "effect":
			return getEffectConfig({ element });
		case "template-clip":
			return getTemplateClipConfig({ element });
	}
}

function getTemplateClipConfig({
	element,
}: {
	element: TemplateClipElement;
}): ElementPropertiesConfig {
	return {
		defaultTab: "template",
		tabs: [
			{
				id: "template",
				label: "editor.panels.properties.tab.template",
				icon: <HugeiconsIcon icon={LayoutGridIcon} size={16} />,
				content: ({ trackId }) => (
					<TemplateClipTab element={element} trackId={trackId} />
				),
			},
		],
	};
}
