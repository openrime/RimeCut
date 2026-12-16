import type { ParamDefinition, ParamValues } from "@/lib/params";

export type EffectCategory =
	| "grading"
	| "color"
	| "filter"
	| "distort"
	| "stylize"
	| "glitch"
	| "halftone"
	| "film"
	| "generate";

export const EFFECT_CATEGORY_ORDER: readonly EffectCategory[] = [
	"grading",
	"color",
	"filter",
	"stylize",
	"distort",
	"halftone",
	"glitch",
	"film",
	"generate",
];

export interface Effect {
	id: string;
	type: string;
	params: ParamValues;
	enabled: boolean;
}

export type EffectUniformValue = number | number[];

export type EffectBindingData = { type: "f32_storage"; data: number[] };

export interface EffectPass {
	shader: string;
	uniforms: Record<string, EffectUniformValue>;
	packedParams?: number[];
	auxTextureId?: string;
	lut3dAssetId?: string;
	bindings?: Record<string, EffectBindingData>;
	/** Resource namespace for program passes. */
	namespace?: string;
	/** Execution kind; defaults to a fragment render pass. */
	op?: "render" | "compute" | "copy" | "clear" | "readback";
	dispatch?: [number, number, number];
	textures?: EffectProgramTextureBinding[];
	storage?: EffectProgramStorageBinding[];
	resources?: EffectProgramResourceDecl[];
	target?: EffectProgramTarget;
	copy?: EffectProgramCopy;
	clear?: EffectProgramClear;
	readback?: EffectProgramReadback;
	/** Stable tap ID for this pass's output. */
	captureId?: string;
	/** Render this leading pass into `captureId` without feeding the main chain. */
	captureOnly?: boolean;
}

export type EffectProgramResourceRef =
	| { kind: "named"; id: string }
	| { kind: "tap"; id: string }
	| { kind: "frame-source" }
	| { kind: "frame-aux" };

export type EffectProgramTarget =
	| { kind: "texture"; id: string }
	| { kind: "buffer"; id: string };

export type EffectProgramStorageValue =
	| { kind: "inline"; data: number[] }
	| { kind: "named"; id: string }
	| { kind: "tap"; id: string };

export type EffectProgramResourceDecl =
	| {
			kind: "texture";
			id: string;
			width: number;
			height: number;
			format?: "rgba16float" | "rgba8unorm" | "r8unorm" | "r32float";
			persistent?: boolean;
	  }
	| {
			kind: "buffer";
			id: string;
			sizeBytes: number;
			persistent?: boolean;
			zeroInitialize?: boolean;
			/** Allocate for native plugin access. Set on the first declaration. */
			nativeInterop?: boolean;
	  };

export interface EffectProgramTextureBinding {
	group: number;
	binding: number;
	texture: EffectProgramResourceRef;
}

export interface EffectProgramStorageBinding {
	group: number;
	binding: number;
	buffer: EffectProgramStorageValue;
}

export interface EffectProgramCopy {
	source: EffectProgramResourceRef;
	target: EffectProgramTarget;
	offset?: number;
}

export interface EffectProgramClear {
	target: EffectProgramTarget;
	color?: [number, number, number, number];
	value?: number;
}

export interface EffectProgramReadback {
	id: string;
	source: EffectProgramResourceRef;
	offset?: number;
	size?: number;
	bytesPerRow?: number;
	format?: "raw" | "r8" | "f32";
}

export interface EffectPassTemplate {
	shader: string;
	auxTextureUrl?: string;
	uniforms(params: {
		effectParams: ParamValues;
		width: number;
		height: number;
	}): Record<string, EffectUniformValue>;
}

export interface EffectRendererConfig {
	passes: EffectPassTemplate[];
	buildPasses?: (params: {
		effectParams: ParamValues;
		width: number;
		height: number;
	}) => EffectPass[];
}

export interface EffectDefinition {
	type: string;
	name: string;
	category: EffectCategory;
	keywords: string[];
	/** Omit from creation and AI discovery while keeping the type resolvable. */
	discoverable?: boolean;
	params: ParamDefinition[];
	renderer: EffectRendererConfig;
}

export function hexColorToUniform(hex: string): number[] {
	const h = hex.startsWith("#") ? hex.slice(1) : hex;
	const r = parseInt(h.slice(0, 2), 16) / 255;
	const g = parseInt(h.slice(2, 4), 16) / 255;
	const b = parseInt(h.slice(4, 6), 16) / 255;
	const a = h.length >= 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1.0;
	return [r, g, b, a];
}
