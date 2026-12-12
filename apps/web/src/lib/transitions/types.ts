import type { ParamDefinition, ParamValues } from "@/lib/params";
import type { EffectUniformValue } from "@/lib/effects/types";

export interface Transition {
	id: string;
	type: string;
	duration: number;
	params: ParamValues;
	enabled: boolean;
}

export type TransitionCategory =
	| "fade"
	| "wipe"
	| "slide"
	| "zoom"
	| "distort"
	| "blur"
	| "stylize"
	| "3d"
	| "gl-transitions";

export interface TransitionRendererConfig {
	shader: string;
	buildUniforms?: (params: {
		transitionParams: ParamValues;
		progress: number;
		width: number;
		height: number;
	}) => Record<string, EffectUniformValue>;
}

export interface TransitionDefinition {
	type: string;
	name: string;
	category: TransitionCategory;
	keywords: string[];
	params: ParamDefinition[];
	renderer: TransitionRendererConfig;
}
