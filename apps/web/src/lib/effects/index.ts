import { generateUUID } from "@/utils/id";
import { buildDefaultParamValues } from "@/lib/registry";
import { effectsRegistry } from "./registry";
import type { ParamValues } from "@/lib/params";
import type {
	Effect,
	EffectDefinition,
	EffectPass,
	EffectUniformValue,
} from "@/lib/effects/types";
import { VISUAL_ELEMENT_TYPES } from "@/lib/timeline";

export { effectsRegistry } from "./registry";
export { registerDefaultEffects } from "./definitions";

export function completeEffectParams(
	definition: EffectDefinition,
	params: ParamValues | null | undefined,
): ParamValues {
	let completed = params;
	for (const param of definition.params) {
		const value = completed?.[param.key];
		if (value !== undefined && value !== null) continue;
		if (!completed || completed === params) completed = { ...(params ?? {}) };
		completed[param.key] = param.default;
	}
	return completed ?? {};
}

export function packUniforms(
	uniforms: Record<string, EffectUniformValue>,
): number[] {
	const keys = Object.keys(uniforms).sort();
	const result: number[] = [];
	for (const key of keys) {
		const val = uniforms[key];
		if (Array.isArray(val)) {
			for (let i = 0; i < val.length; i++) result.push(val[i]);
		} else {
			result.push(val);
		}
	}
	return result;
}

export function resolveEffectPasses({
	definition,
	effectParams,
	width,
	height,
}: {
	definition: EffectDefinition;
	effectParams: ParamValues;
	width: number;
	height: number;
}): EffectPass[] {
	const completedParams = completeEffectParams(definition, effectParams);
	let passes: EffectPass[];
	if (definition.renderer.buildPasses) {
		passes = definition.renderer.buildPasses({
			effectParams: completedParams,
			width,
			height,
		});
	} else {
		passes = definition.renderer.passes.map((pass) => ({
			shader: pass.shader,
			uniforms: pass.uniforms({
				effectParams: completedParams,
				width,
				height,
			}),
			...(pass.auxTextureUrl
				? { auxTextureId: `aux:${pass.auxTextureUrl}` }
				: {}),
		}));
	}
	return passes.map((p) => ({
		...p,
		packedParams: packUniforms(p.uniforms),
	}));
}

export const EFFECT_TARGET_ELEMENT_TYPES = VISUAL_ELEMENT_TYPES;

export function buildDefaultEffectInstance({
	effectType,
}: {
	effectType: string;
}): Effect {
	const definition = effectsRegistry.get(effectType);
	const params: ParamValues = buildDefaultParamValues(definition.params);

	return {
		id: generateUUID(),
		type: effectType,
		params,
		enabled: true,
	};
}
