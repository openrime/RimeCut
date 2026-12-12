import type { TemplateDefinition } from "../types";
import {
	textElement,
	makeScene,
	videoPlaceholder,
	placeholderAsset,
	fadeInOut,
	slideUpFadeIn,
	textParam,
	colorParam,
	durationParam,
} from "./helpers";

const PLACEHOLDER_ASSET_ID = "asset-bg-placeholder";

const minimalLine: TemplateDefinition = {
	id: "tpl-lt-minimal-line",
	version: 1,
	name: "Minimal Line Lower Third",
	description: "Minimalist lower third with line accent",
	thumbnail: "/effects/template_thumb.webp",
	tags: ["lower-third", "minimal", "clean"],
	category: "lower-third",
	level: "clip",
	duration: 5 * 120000,
	aspectRatio: "16:9",
	params: [
		textParam("personName", "Name", "John Doe", "lt-name"),
		textParam("personTitle", "Title", "CEO & Founder", "lt-title"),
		colorParam("accentColor", "Accent Color", "#FFFFFF", [
			{ elementId: "lt-name", path: "params.color" },
		]),
		durationParam(5, 2, 10),
	],
	elements: [
		textElement({
			id: "lt-name",
			name: "Name",
			startSec: 0,
			durSec: 5,
			text: "John Doe",
			fontSize: 28,
			fontWeight: "bold",
			color: "#FFFFFF",
			textAlign: "left",
			animations: {
				...slideUpFadeIn("n", 0.3, 15),
				...fadeInOut("nf", 5, 0.3),
			},
		}),
		textElement({
			id: "lt-title",
			name: "Title",
			startSec: 0.15,
			durSec: 4.85,
			text: "CEO & Founder",
			fontSize: 18,
			color: "#CCCCCC",
			textAlign: "left",
			animations: {
				...slideUpFadeIn("t", 0.3, 15),
				...fadeInOut("tf", 4.85, 0.3),
			},
		}),
	] as unknown as TemplateDefinition["elements"],
	scene: makeScene({
		id: "s-lt",
		name: "Minimal Line Lower Third",
		overlayTracks: [],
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

export const lowerThirdTemplates = [minimalLine];
