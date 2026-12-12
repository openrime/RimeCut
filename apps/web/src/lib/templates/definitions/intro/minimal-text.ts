import type { TemplateDefinition } from "../../types";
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
} from "../helpers";

const PLACEHOLDER_ASSET_ID = "asset-bg-placeholder";

export const minimalTextIntroTemplate: TemplateDefinition = {
	id: "tpl-intro-minimal-text",
	version: 1,
	name: "Minimal Text Intro",
	description: "Clean minimalist text intro, suitable for vlogs and tutorials",
	thumbnail: "/effects/template_thumb.webp",
	tags: ["intro", "minimal", "clean", "text"],
	category: "intro",
	level: "template",
	duration: 4 * 120000,
	aspectRatio: "16:9",
	params: [
		textParam("mainTitle", "Main Title", "HELLO WORLD", "title-main"),
		textParam("subtitle", "Subtitle", "A short film", "title-sub"),
		colorParam("textColor", "Text Color", "#FFFFFF", [
			{ elementId: "title-main", path: "params.color" },
			{ elementId: "title-sub", path: "params.color" },
		]),
		durationParam(4),
	],
	scene: makeScene({
		id: "scene-minimal-text",
		name: "Minimal Text Intro",
		overlayTracks: [
			{
				id: "track-text",
				name: "Text",
				type: "text",
				elements: [
					textElement({
						id: "title-main",
						name: "Main Title",
						startSec: 0.3,
						durSec: 3.4,
						text: "HELLO WORLD",
						fontSize: 64,
						fontWeight: "bold",
						letterSpacing: 8,
						animations: {
							...fadeInOut("main", 3.4, 0.4),
							...scaleIn("main", 0.4, 0.95),
						},
					}),
					textElement({
						id: "title-sub",
						name: "Subtitle",
						startSec: 0.6,
						durSec: 3.1,
						text: "A short film",
						fontSize: 22,
						color: "#AAAAAA",
						letterSpacing: 4,
						animations: fadeInOut("sub", 3.1, 0.5),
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
