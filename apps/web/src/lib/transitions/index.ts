import type { ParamValues } from "@/lib/params";
import type { EffectUniformValue } from "@/lib/effects/types";
import { buildDefaultParamValues } from "@/lib/registry";
import { generateUUID } from "@/utils/id";
import type { Transition, TransitionDefinition } from "./types";
import { transitionsRegistry } from "./registry";

export { transitionsRegistry } from "./registry";
export { registerDefaultTransitions } from "./definitions";
export { resolveTransitionsAtTime } from "./resolve";
export type {
	Transition,
	TransitionDefinition,
	TransitionCategory,
	TransitionRendererConfig,
} from "./types";
export type { ResolvedTransition } from "./resolve";

export function resolveTransitionUniforms({
	definition,
	transitionParams,
	progress,
	width,
	height,
}: {
	definition: TransitionDefinition;
	transitionParams: ParamValues;
	progress: number;
	width: number;
	height: number;
}): Record<string, EffectUniformValue> {
	if (definition.renderer.buildUniforms) {
		return definition.renderer.buildUniforms({
			transitionParams,
			progress,
			width,
			height,
		});
	}
	return {};
}

export function buildDefaultTransitionInstance({
	transitionType,
	elementAId,
	elementBId,
	duration,
}: {
	transitionType: string;
	elementAId: string;
	elementBId: string;
	duration: number;
}): {
	id: string;
	type: string;
	duration: number;
	params: ParamValues;
	enabled: boolean;
	elementAId: string;
	elementBId: string;
} {
	const definition = transitionsRegistry.get(transitionType);
	const params = buildDefaultParamValues(definition.params);
	return {
		id: generateUUID(),
		type: transitionType,
		duration,
		params,
		enabled: true,
		elementAId,
		elementBId,
	};
}
