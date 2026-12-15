import { describe, expect, test } from "bun:test";
import type { EditorCore } from "@/core";
import { buildEffectParamPath } from "@/lib/animation/effect-param-channel";
import {
	buildMaskParamPath,
	buildMaskPointParamPath,
} from "@/lib/animation/mask-param-channel";
import type { ElementAnimations } from "@/lib/animation/types";
import { resolveAnimationPathValueAtTime } from "@/lib/animation/resolve";
import type { Effect } from "@/lib/effects/types";
import type { Mask } from "@/lib/masks/types";
import { mediaTime, TICKS_PER_SECOND } from "@/lib/wasm";
import type {
	TemplateClipElement,
	TScene,
	VideoElement,
	VideoTrack,
} from "@/lib/timeline/types";
import type { TemplateDefinition } from "@/lib/templates/types";
import { TemplateManager } from "../template-manager";

const S = TICKS_PER_SECOND;

function animationFor(effectId: string, maskId: string): ElementAnimations {
	return {
		[buildEffectParamPath({ effectId, paramKey: "opacity" })]: {
			keys: [
				{
					id: "effect-key",
					time: mediaTime({ ticks: 2 * S }),
					value: 0.25,
					segmentToNext: "linear",
					tangentMode: "auto",
				},
			],
		},
		[buildMaskParamPath({ maskId, paramKey: "centerX" })]: {
			keys: [
				{
					id: "mask-key",
					time: mediaTime({ ticks: S }),
					value: 0.4,
					segmentToNext: "linear",
					tangentMode: "auto",
				},
			],
		},
		[buildMaskPointParamPath({
			maskId,
			pointId: "control-old",
			paramKey: "outX",
		})]: {
			keys: [
				{
					id: "point-key",
					time: mediaTime({ ticks: S }),
					value: 0.2,
					segmentToNext: "linear",
					tangentMode: "auto",
				},
			],
		},
	};
}

function effect(id: string): Effect {
	return { id, type: "brightness", params: { opacity: 0.8 }, enabled: true };
}

function mask(id: string): Mask {
	return {
		id,
		type: "freeform",
		params: {
			centerX: 0.5,
			centerY: 0.5,
			rotation: 0,
			scale: 1,
			feather: 0,
			inverted: false,
			strokeColor: "#ffffff",
			strokeWidth: 0,
			strokeAlign: "inside",
			path: [
				{ id: "control-old", x: -0.2, y: 0, inX: 0, inY: 0, outX: 0, outY: 0 },
			],
			closed: false,
		},
	};
}

function videoElement(
	id: string,
	effectId: string,
	maskId: string,
	mediaId = "media-1",
): VideoElement {
	return {
		id,
		type: "video",
		name: id,
		mediaId,
		startTime: mediaTime({ ticks: 0 }),
		duration: mediaTime({ ticks: 4 * S }),
		trimStart: mediaTime({ ticks: 0 }),
		trimEnd: mediaTime({ ticks: 0 }),
		params: {},
		effects: [effect(effectId)],
		masks: [mask(maskId)],
		animations: animationFor(effectId, maskId),
	};
}

function videoTrack(id: string, elements: VideoTrack["elements"]): VideoTrack {
	return {
		id,
		name: id,
		type: "video",
		elements,
		muted: false,
		hidden: false,
	};
}

function scene(
	id: string,
	mainElements: VideoTrack["elements"],
	overlayElements: VideoTrack["elements"],
): TScene {
	return {
		id,
		name: id,
		isMain: false,
		bookmarks: [],
		createdAt: new Date("2026-01-01T00:00:00.000Z"),
		updatedAt: new Date("2026-01-01T00:00:00.000Z"),
		tracks: {
			main: videoTrack(`${id}-main`, mainElements),
			overlay: [videoTrack(`${id}-overlay`, overlayElements)],
			audio: [],
		},
	};
}

function nestedClip(templateScene: TScene): TemplateClipElement {
	return {
		id: "nested-clip-old",
		type: "template-clip",
		name: "Nested",
		templateId: "nested-template",
		templateScene,
		templateMeta: {
			name: "Nested",
			thumbnail: "",
			editableTexts: [],
			replaceableMedia: [],
		},
		textOverrides: {},
		mediaOverrides: {},
		startTime: mediaTime({ ticks: 0 }),
		duration: mediaTime({ ticks: 4 * S }),
		trimStart: mediaTime({ ticks: 0 }),
		trimEnd: mediaTime({ ticks: 0 }),
		params: {},
	};
}

function template(sceneValue: TScene): TemplateDefinition {
	return {
		id: "template-id-remap",
		version: 1,
		name: "ID remap",
		description: "",
		thumbnail: "",
		tags: [],
		category: "intro",
		level: "template",
		duration: mediaTime({ ticks: 4 * S }),
		aspectRatio: "16:9",
		params: [],
		scene: sceneValue,
		assets: [],
		source: "builtin",
		createdAt: "2026-01-01T00:00:00.000Z",
	};
}

function manager(): TemplateManager {
	return new TemplateManager({} as EditorCore);
}

function expectRemappedAnimations(element: VideoElement, prefix: string) {
	const effectId = element.effects?.[0].id;
	const maskId = element.masks?.[0].id;
	if (!effectId || !maskId) throw new Error("Missing animated entities");
	expect(effectId).not.toBe(`${prefix}-effect-old`);
	expect(maskId).not.toBe(`${prefix}-mask-old`);
	const effectPath = buildEffectParamPath({ effectId, paramKey: "opacity" });
	const maskPath = buildMaskParamPath({ maskId, paramKey: "centerX" });
	const pointPath = buildMaskPointParamPath({
		maskId,
		pointId: "control-old",
		paramKey: "outX",
	});
	expect(element.animations?.[effectPath]).toBeDefined();
	expect(element.animations?.[maskPath]).toBeDefined();
	expect(element.animations?.[pointPath]).toBeDefined();
	expect(element.masks?.[0].id).not.toBe(`${prefix}-mask-old`);
	expect(
		element.animations?.[`effects.${prefix}-effect-old.params.opacity`],
	).toBeUndefined();
	expect(
		element.animations?.[`masks.${prefix}-mask-old.params.centerX`],
	).toBeUndefined();
	expect(
		resolveAnimationPathValueAtTime({
			animations: element.animations,
			propertyPath: effectPath,
			localTime: 2 * S,
			fallbackValue: 0,
		}),
	).toBe(0.25);
	expect(
		resolveAnimationPathValueAtTime({
			animations: element.animations,
			propertyPath: maskPath,
			localTime: S,
			fallbackValue: 0,
		}),
	).toBe(0.4);
	expect(
		resolveAnimationPathValueAtTime({
			animations: element.animations,
			propertyPath: pointPath,
			localTime: S,
			fallbackValue: 0,
		}),
	).toBe(0.2);
}

describe("TemplateManager ID regeneration", () => {
	test("remaps effect and mask animation paths on main, overlay, and nested clips", () => {
		const nested = scene(
			"nested-scene-old",
			[videoElement("nested-main-old", "nested-effect-old", "nested-mask-old")],
			[
				videoElement(
					"nested-overlay-old",
					"nested-overlay-effect-old",
					"nested-overlay-mask-old",
				),
			],
		);
		const root = scene(
			"root-scene-old",
			[
				videoElement("main-old", "main-effect-old", "main-mask-old"),
				nestedClip(nested),
			],
			[videoElement("overlay-old", "overlay-effect-old", "overlay-mask-old")],
		);
		const templates = manager();
		templates.store.register(template(root));

		const result = templates.insertTemplateScene("template-id-remap");

		expect(result).not.toBeNull();
		if (!result) return;

		const main = result.tracks.main.elements[0];
		const overlay = result.tracks.overlay[0].elements[0];
		if (main.type !== "video" || overlay.type !== "video")
			throw new Error("fixture");
		expectRemappedAnimations(main, "main");
		expectRemappedAnimations(overlay, "overlay");

		const nestedElement = result.tracks.main.elements[1];
		if (nestedElement.type !== "template-clip") throw new Error("fixture");
		expect(nestedElement.templateScene.id).not.toBe("nested-scene-old");
		const nestedMain = nestedElement.templateScene.tracks.main.elements[0];
		const nestedOverlay =
			nestedElement.templateScene.tracks.overlay[0].elements[0];
		if (nestedMain.type !== "video" || nestedOverlay.type !== "video")
			throw new Error("fixture");
		expectRemappedAnimations(nestedMain, "nested");
		expectRemappedAnimations(nestedOverlay, "nested-overlay");
	});
});
