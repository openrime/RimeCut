import type { TemplateDefinition } from "../types";
import {
	textElement,
	makeScene,
	videoPlaceholder,
	placeholderAsset,
	fadeInOut,
	textParam,
	colorParam,
	durationParam,
} from "./helpers";

const PLACEHOLDER_ASSET_ID = "asset-bg-placeholder";

const subscribeCta: TemplateDefinition = {
	id: "tpl-outro-subscribe-cta",
	version: 1,
	name: "Subscribe CTA Outro",
	description: "Subscribe CTA outro with channel name and call-to-action",
	thumbnail: "/effects/template_thumb.webp",
	tags: ["outro", "subscribe", "cta", "youtube"],
	category: "outro",
	level: "template",
	duration: 5 * 120000,
	aspectRatio: "16:9",
	params: [
		textParam("channelName", "Channel Name", "MY CHANNEL", "title-channel"),
		textParam("ctaText", "CTA Text", "SUBSCRIBE & LIKE", "title-cta"),
		colorParam("accentColor", "Accent Color", "#FF0000", [
			{ elementId: "title-cta", path: "params.color" },
		]),
		durationParam(5),
	],
	scene: makeScene({
		id: "scene-subscribe-cta",
		name: "Subscribe CTA Outro",
		overlayTracks: [
			{
				id: "track-text",
				name: "Text",
				type: "text",
				elements: [
					textElement({
						id: "title-channel",
						name: "Channel Name",
						startSec: 0.3,
						durSec: 4.4,
						text: "MY CHANNEL",
						fontSize: 56,
						fontWeight: "bold",
						animations: fadeInOut("ch", 4.4, 0.4),
					}),
					textElement({
						id: "title-cta",
						name: "CTA",
						startSec: 0.8,
						durSec: 3.9,
						text: "SUBSCRIBE & LIKE",
						fontSize: 28,
						color: "#FF0000",
						letterSpacing: 4,
						animations: fadeInOut("cta", 3.9, 0.5),
					}),
					textElement({
						id: "title-thanks",
						name: "Thanks",
						startSec: 1.2,
						durSec: 3.5,
						text: "Thanks for watching!",
						fontSize: 20,
						color: "#999999",
						animations: fadeInOut("thx", 3.5, 0.5),
					}),
				],
			},
		],
		mainElements: [
			videoPlaceholder({ durSec: 5, assetId: PLACEHOLDER_ASSET_ID }),
		],
	}) as TemplateDefinition["scene"],
	assets: [
		placeholderAsset({ id: PLACEHOLDER_ASSET_ID, name: "Background Media" }),
	],
	source: "builtin",
	author: "RimeCut",
	createdAt: "2025-01-01",
};

export const outroTemplates = [subscribeCta];
