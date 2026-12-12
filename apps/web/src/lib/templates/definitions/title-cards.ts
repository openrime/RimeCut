import type { TemplateDefinition } from "../types";
import {
	textElement,
	makeScene,
	videoPlaceholder,
	placeholderAsset,
	fadeInOut,
	scaleIn,
	textParam,
	colorParam,
	durationParam,
} from "./helpers";

const PLACEHOLDER_ASSET_ID = "asset-bg-placeholder";

const fullscreenTitle: TemplateDefinition = {
	id: "tpl-tc-fullscreen-title",
	version: 1,
	name: "Fullscreen Title Card",
	description: "Large fullscreen title card display",
	thumbnail: "/effects/template_thumb.webp",
	tags: ["title-card", "fullscreen", "bold"],
	category: "title-card",
	level: "template",
	duration: 4 * 120000,
	aspectRatio: "16:9",
	params: [
		textParam("title", "Title", "CHAPTER ONE", "tc-title"),
		textParam("subtitle", "Subtitle", "The Beginning", "tc-sub"),
		durationParam(4),
	],
	scene: makeScene({
		id: "scene-tc-full",
		name: "Fullscreen Title Card",
		overlayTracks: [
			{
				id: "track-text",
				name: "Text",
				type: "text",
				elements: [
					textElement({
						id: "tc-title",
						name: "Title",
						startSec: 0.3,
						durSec: 3.4,
						text: "CHAPTER ONE",
						fontSize: 80,
						fontWeight: "bold",
						letterSpacing: 10,
						animations: {
							...fadeInOut("tc", 3.4, 0.4),
							...scaleIn("tc", 0.4, 0.9),
						},
					}),
					textElement({
						id: "tc-sub",
						name: "Subtitle",
						startSec: 0.6,
						durSec: 3.1,
						text: "The Beginning",
						fontSize: 24,
						color: "#888888",
						letterSpacing: 4,
						animations: fadeInOut("tcs", 3.1, 0.5),
					}),
				],
			},
		],
		mainElements: [
			videoPlaceholder({ durSec: 4, assetId: PLACEHOLDER_ASSET_ID }),
		],
	}) as TemplateDefinition["scene"],
	assets: [
		placeholderAsset({ id: PLACEHOLDER_ASSET_ID, name: "Background Media" }),
	],
	source: "builtin",
	author: "RimeCut",
	createdAt: "2025-01-01",
};

export const titleCardTemplates = [fullscreenTitle];
