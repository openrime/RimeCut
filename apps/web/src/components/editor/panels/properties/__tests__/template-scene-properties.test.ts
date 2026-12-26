import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EditorCore } from "@/core";
import { buildDefaultScene } from "@/lib/scenes";
import type { TemplateDefinition } from "@/lib/templates/types";
import type {
	TScene,
	TimelineElement,
	TextElement,
	VideoElement,
} from "@/lib/timeline/types";
import { mediaTimeFromSeconds, ZERO_MEDIA_TIME } from "@/lib/wasm";
import { EmptyView } from "../empty-view";
import { getPropertiesConfig } from "../registry";

const editor = EditorCore.getInstance();
const restores: Array<() => void> = [];
const timing = {
	startTime: ZERO_MEDIA_TIME,
	duration: mediaTimeFromSeconds({ seconds: 5 }),
	trimStart: ZERO_MEDIA_TIME,
	trimEnd: ZERO_MEDIA_TIME,
};
const video: VideoElement = {
	...timing,
	id: "panorama",
	name: "panorama.mp4",
	type: "video",
	mediaId: "panorama-media",
	params: {},
};
const text: TextElement = {
	...timing,
	id: "title",
	name: "Editable title",
	type: "text",
	editable: true,
	params: { content: "Scene title" },
};
const selectableElements: TimelineElement[] = [
	text,
	{
		...timing,
		id: "sticker",
		name: "Sticker",
		type: "sticker",
		stickerId: "test",
		params: {},
	},
	{
		...timing,
		id: "graphic",
		name: "Graphic",
		type: "graphic",
		definitionId: "rect",
		params: {},
	},
	{
		...timing,
		id: "gauge",
		name: "Gauge",
		type: "gauge",
		gaugeId: "gauge-speed",
		bindings: {},
		unitSystem: "metric",
		params: {},
	},
];

function scene(isMain: boolean, templateId?: string): TScene {
	const result = buildDefaultScene({ name: "Scene", isMain });
	result.tracks.main.elements = [video];
	result.tracks.overlay = [
		{
			id: "text-track",
			name: "Text",
			type: "text",
			hidden: false,
			elements: [text],
		},
	];
	if (templateId !== undefined)
		result.templateMeta = { templateId, appliedParams: {} };
	return result;
}

function renderScene(
	activeScene: TScene | null,
	definition: TemplateDefinition | null = null,
) {
	const active = spyOn(editor.scenes, "getActiveSceneOrNull").mockReturnValue(
		activeScene,
	);
	const template = spyOn(editor.templates, "getTemplate").mockReturnValue(
		definition,
	);
	restores.push(
		() => active.mockRestore(),
		() => template.mockRestore(),
	);
	return renderToStaticMarkup(createElement(EmptyView));
}

function tabIds(activeScene: TScene, element: TimelineElement) {
	return (
		getPropertiesConfig({ activeScene, element, mediaAssets: [] })?.tabs.map(
			(tab) => tab.id,
		) ?? []
	);
}

afterEach(() => {
	for (const restore of restores.splice(0).reverse()) restore();
});

describe("scene template properties", () => {
	for (const isMain of [true, false]) {
		test(`ordinary ${isMain ? "main" : "secondary"} scene has no template controls`, () => {
			const ordinary = scene(isMain);
			const html = renderScene(ordinary);
			expect(html).toContain("editor.panels.properties.empty.description");
			expect(html).not.toContain(
				"editor.panels.properties.template.scene_title",
			);
			expect(html).not.toContain(
				"editor.panels.properties.template.scene_description",
			);
			for (const element of selectableElements) {
				expect(tabIds(ordinary, element)).not.toContain("media");
			}
		});

		test(`template ${isMain ? "main" : "secondary"} scene keeps media controls without its definition`, () => {
			const template = scene(isMain, "unavailable-template");
			const html = renderScene(template);
			expect(html).toContain("editor.panels.properties.template.scene_title");
			expect(html).toContain(
				"editor.panels.properties.template.scene_description",
			);
			expect(html).toContain("editor.panels.properties.template.editable_text");
			expect(html).toContain("panorama.mp4");
			for (const element of selectableElements) {
				expect(tabIds(template, element)).toContain("media");
			}
		});
	}

	for (const metadata of [
		{},
		{ templateId: "" },
		{ templateId: " \t\n " },
		{ templateId: 42 },
		null,
	]) {
		test(`persisted malformed metadata ${JSON.stringify(metadata)} does not enable template controls`, () => {
			const restored: TScene = JSON.parse(
				JSON.stringify({ ...scene(false), templateMeta: metadata }),
			);
			expect(renderScene(restored)).not.toContain(
				"editor.panels.properties.template.scene_description",
			);
			expect(tabIds(restored, text)).not.toContain("media");
		});
	}

	test("loaded template definition exposes its parameters", () => {
		const templateScene = scene(true, "available-template");
		const definition: TemplateDefinition = {
			id: "available-template",
			version: 1,
			name: "Test template",
			description: "Test",
			thumbnail: "",
			tags: [],
			category: "title-card",
			level: "template",
			duration: timing.duration,
			aspectRatio: "16:9",
			scene: templateScene,
			assets: [],
			source: "builtin",
			createdAt: "2026-01-01",
			params: [
				{
					key: "headline",
					label: "Headline parameter",
					type: "text",
					default: "Title",
					bindings: [],
				},
			],
		};
		const html = renderScene(templateScene, definition);
		expect(html).toContain("Test template");
		expect(html).toContain("Headline parameter");
		expect(html).toContain("editor.panels.properties.template.editable_text");
		expect(html).toContain("panorama.mp4");
	});

	test("no active scene renders the ordinary empty state", () => {
		expect(renderScene(null)).toContain(
			"editor.panels.properties.empty.description",
		);
	});

	test("ordinary video and template clip keep their own property tabs", () => {
		const ordinary = scene(false);
		expect(tabIds(ordinary, video)).toContain("media");
		const clip: TimelineElement = {
			...timing,
			id: "template-clip",
			name: "Template clip",
			type: "template-clip",
			params: {},
			templateId: "clip-template",
			templateScene: scene(false),
			templateMeta: {
				name: "Template clip",
				thumbnail: "",
				editableTexts: [],
				replaceableMedia: [],
			},
			textOverrides: {},
			mediaOverrides: {},
		};
		expect(tabIds(ordinary, clip)).toEqual(["template"]);
		expect(renderScene(ordinary)).not.toContain(
			"editor.panels.properties.template.scene_title",
		);
	});
});
