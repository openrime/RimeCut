import { describe, expect, test } from "bun:test";
import {
	buildEffectParamPath,
	resolveEffectParamsAtTime,
} from "@/lib/animation/effect-param-channel";
import type { ElementAnimations } from "@/lib/animation/types";
import { EffectLayerNode } from "@/services/renderer/nodes/effect-layer-node";
import {
	completeEffectParams,
	effectsRegistry,
	registerDefaultEffects,
	resolveEffectPasses,
} from "@/lib/effects";
import { EFFECT_CATEGORY_ORDER } from "@/lib/effects/types";
import { ZERO_MEDIA_TIME } from "@/lib/wasm";

registerDefaultEffects();

const colorAdjust = effectsRegistry.get("effect-color-adjust");

describe("Color Adjust grading", () => {
	test("defines the five controls and packs their identity values into five slots", () => {
		expect(EFFECT_CATEGORY_ORDER.slice(0, 2)).toEqual(["grading", "color"]);
		expect(colorAdjust.category).toBe("grading");
		expect(colorAdjust.params).toMatchObject([
			{ key: "exposure", default: 0, min: -5, max: 5, step: 0.1 },
			{ key: "brightness", default: 0, min: -1, max: 1, step: 0.02 },
			{ key: "contrast", default: 1, min: 0, max: 4, step: 0.02 },
			{
				key: "hue",
				label: "hue_turns",
				default: 0,
				min: -0.5,
				max: 0.5,
				step: 0.01,
			},
			{ key: "saturation", default: 1, min: 0, max: 2, step: 0.02 },
		]);

		const [pass] = resolveEffectPasses({
			definition: colorAdjust,
			effectParams: { exposure: 0, contrast: 1, saturation: 1 },
			width: 1,
			height: 1,
		});
		expect(pass?.packedParams).toEqual([0, 1, 0, 0, 1]);
	});

	test("completes nullish fields in a copy and preserves explicit values and unknown fields", () => {
		const withBooleanDefault = {
			...colorAdjust,
			params: [
				...colorAdjust.params,
				{
					key: "enabled",
					label: "enabled",
					type: "boolean" as const,
					default: true,
				},
			],
		};
		const stored = JSON.parse(
			'{"exposure":0,"brightness":null,"hue":null,"enabled":false,"extensionValue":null}',
		);

		const completed = completeEffectParams(withBooleanDefault, stored);

		expect(completed).toEqual(
			JSON.parse(
				'{"exposure":0,"brightness":0,"contrast":1,"hue":0,"saturation":1,"enabled":false,"extensionValue":null}',
			),
		);
		expect(completed).not.toBe(stored);
		expect(stored).toEqual(
			JSON.parse(
				'{"exposure":0,"brightness":null,"hue":null,"enabled":false,"extensionValue":null}',
			),
		);
		expect(completeEffectParams(colorAdjust, stored)).not.toBe(stored);
		const complete = {
			exposure: 0,
			brightness: 0,
			contrast: 1,
			hue: 0,
			saturation: 1,
		};
		expect(completeEffectParams(colorAdjust, complete)).toBe(complete);
	});

	test("applies animation to parameters completed from definition defaults", () => {
		const effectId = "clip-effect";
		const params = completeEffectParams(colorAdjust, {});
		const animations: ElementAnimations = {
			[buildEffectParamPath({ effectId, paramKey: "hue" })]: {
				keys: [
					{
						id: "start",
						time: ZERO_MEDIA_TIME,
						value: 0.25,
						segmentToNext: "linear",
						tangentMode: "flat",
					},
				],
			},
		};

		const resolved = resolveEffectParamsAtTime({
			effectId,
			params,
			animations,
			localTime: 0,
		});
		expect(resolved).toMatchObject({ brightness: 0, hue: 0.25, saturation: 1 });
	});

	test("hides only redundant legacy create entries while retaining their definitions", () => {
		const legacy: Record<string, string[]> = {
			"effect-brightness": ["bright"],
			"effect-exposure-adjust": ["inputEV"],
			"effect-color-controls": ["bright", "contrast", "hue", "saturation"],
			"effect-hue-saturation": ["hue", "saturation"],
		};
		for (const [type, keys] of Object.entries(legacy)) {
			const definition = effectsRegistry.get(type);
			expect(definition.params.map(({ key }) => key)).toEqual(keys);
			expect(definition.discoverable).toBe(false);
		}

		const discoverable = effectsRegistry.getDiscoverable();
		expect(
			discoverable.filter(({ type }) => type === "effect-color-adjust"),
		).toHaveLength(1);
		expect(discoverable.some(({ type }) => Object.hasOwn(legacy, type))).toBe(
			false,
		);
	});
});
