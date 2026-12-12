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
import { LINEAR as LIN } from "@/lib/animation/text-animation";

const PLACEHOLDER_ASSET_ID = "asset-bg-placeholder";

const typewriter: TemplateDefinition = {
	id: "tpl-ta-typewriter",
	version: 1,
	name: "Typewriter Effect",
	description: "Character-by-character typewriter text animation",
	thumbnail: "/effects/template_thumb.webp",
	tags: ["text-animation", "typewriter", "typing"],
	category: "text-animation",
	level: "template",
	duration: 5 * 120000,
	aspectRatio: "16:9",
	params: [
		textParam(
			"text",
			"Text Content",
			"Hello, World!\nWelcome to RimeCut.",
			"ta-text",
		),
		colorParam("textColor", "Text Color", "#FFFFFF", [
			{ elementId: "ta-text", path: "params.color" },
		]),
		durationParam(5),
	],
	scene: makeScene({
		id: "scene-ta-typewriter",
		name: "Typewriter Effect",
		overlayTracks: [
			{
				id: "track-text",
				name: "Text",
				type: "text",
				elements: [
					textElement({
						id: "ta-text",
						name: "Text",
						startSec: 0.3,
						durSec: 4.4,
						text: "Hello, World!\nWelcome to RimeCut.",
						fontSize: 48,
						fontWeight: "bold",
						textAnimation: {
							entrance: {
								type: "typewriter",
								duration: 1200,
								stagger: 2400,
								unit: "character",
								easing: LIN,
							},
						},
						animations: fadeInOut("ta", 4.4, 0.3),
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

export const textAnimationTemplates = [typewriter];
