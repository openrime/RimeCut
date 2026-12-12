import type { ParamDefinition, ParamValue, ParamValues } from "@/lib/params";
import { MIN_TRANSFORM_SCALE } from "@/lib/animation/transform";
import type { BlendMode } from "@/lib/rendering";
import type { ElementType, TimelineElement } from "@/lib/timeline";
import { DEFAULTS } from "@/lib/timeline/defaults";
import { VOLUME_DB_MAX, VOLUME_DB_MIN } from "@/lib/timeline/audio-constants";
import { CORNER_RADIUS_MAX, CORNER_RADIUS_MIN } from "@/lib/text/background";
import { DefinitionRegistry } from "@/lib/registry";

export type ElementParamDefinition<TKey extends string = string> =
	ParamDefinition<TKey> & {
		read?: ({ element }: { element: TimelineElement }) => ParamValue | null;
		write?: ({
			element,
			value,
		}: {
			element: TimelineElement;
			value: ParamValue;
		}) => TimelineElement;
	};

export function buildDefaultParamValues(
	params: readonly ParamDefinition[],
): ParamValues {
	const values: ParamValues = {};
	for (const param of params) {
		values[param.key] = param.default;
	}
	return values;
}

// `label` and each `option.label` are i18n keys resolved against the
// `editor.params` namespace by `PropertyParamField`. Plugin params can
// use plugin-scoped keys or leave a literal string; the label helper
// falls back to the raw value when the key is unknown.

const BLEND_MODE_OPTIONS: Array<{ value: BlendMode; label: string }> = [
	{ value: "normal", label: "blend_mode_option.normal" },
	{ value: "darken", label: "blend_mode_option.darken" },
	{ value: "multiply", label: "blend_mode_option.multiply" },
	{ value: "color-burn", label: "blend_mode_option.color_burn" },
	{ value: "lighten", label: "blend_mode_option.lighten" },
	{ value: "screen", label: "blend_mode_option.screen" },
	{ value: "plus-lighter", label: "blend_mode_option.plus_lighter" },
	{ value: "color-dodge", label: "blend_mode_option.color_dodge" },
	{ value: "overlay", label: "blend_mode_option.overlay" },
	{ value: "soft-light", label: "blend_mode_option.soft_light" },
	{ value: "hard-light", label: "blend_mode_option.hard_light" },
	{ value: "difference", label: "blend_mode_option.difference" },
	{ value: "exclusion", label: "blend_mode_option.exclusion" },
	{ value: "hue", label: "blend_mode_option.hue" },
	{ value: "saturation", label: "blend_mode_option.saturation" },
	{ value: "color", label: "blend_mode_option.color" },
	{ value: "luminosity", label: "blend_mode_option.luminosity" },
];

const visualElementParams: ElementParamDefinition[] = [
	{
		key: "transform.positionX",
		label: "element.transform.position_x",
		type: "number",
		default: DEFAULTS.element.transform.position.x,
		min: -100_000,
		sliderMin: -3_000,
		sliderMax: 3_000,
		step: 1,
	},
	{
		key: "transform.positionY",
		label: "element.transform.position_y",
		type: "number",
		default: DEFAULTS.element.transform.position.y,
		min: -100_000,
		sliderMin: -3_000,
		sliderMax: 3_000,
		step: 1,
	},
	{
		key: "transform.scaleX",
		label: "element.transform.scale_x",
		type: "number",
		default: DEFAULTS.element.transform.scaleX,
		min: MIN_TRANSFORM_SCALE,
		sliderMin: MIN_TRANSFORM_SCALE,
		sliderMax: 5,
		step: 0.01,
	},
	{
		key: "transform.scaleY",
		label: "element.transform.scale_y",
		type: "number",
		default: DEFAULTS.element.transform.scaleY,
		min: MIN_TRANSFORM_SCALE,
		sliderMin: MIN_TRANSFORM_SCALE,
		sliderMax: 5,
		step: 0.01,
	},
	{
		key: "transform.rotate",
		label: "element.transform.rotate",
		type: "number",
		default: DEFAULTS.element.transform.rotate,
		min: -360,
		max: 360,
		step: 1,
	},
	{
		key: "opacity",
		label: "element.opacity",
		type: "number",
		default: DEFAULTS.element.opacity,
		min: 0,
		max: 1,
		step: 0.01,
	},
	{
		key: "blendMode",
		label: "element.blend_mode",
		type: "select",
		default: DEFAULTS.element.blendMode,
		keyframable: false,
		options: BLEND_MODE_OPTIONS,
	},
];

const audioElementParams: ElementParamDefinition[] = [
	{
		key: "volume",
		label: "element.volume",
		type: "number",
		default: DEFAULTS.element.volume,
		min: VOLUME_DB_MIN,
		max: VOLUME_DB_MAX,
		step: 0.01,
	},
	{
		key: "muted",
		label: "element.muted",
		type: "boolean",
		default: false,
		keyframable: false,
	},
];

const textElementParams: ElementParamDefinition[] = [
	{
		key: "content",
		label: "text.content",
		type: "text",
		default: "Default text",
		keyframable: false,
	},
	{
		key: "fontFamily",
		label: "text.font_family",
		type: "font",
		default: "Arial",
		keyframable: false,
	},
	{
		key: "fontSize",
		label: "text.font_size",
		type: "number",
		default: 15,
		min: 1,
		step: 1,
	},
	{
		key: "color",
		label: "text.color",
		type: "color",
		default: "#ffffff",
	},
	{
		key: "textAlign",
		label: "text.text_align",
		type: "select",
		default: "center",
		keyframable: false,
		options: [
			{ value: "left", label: "text.align_left" },
			{ value: "center", label: "text.align_center" },
			{ value: "right", label: "text.align_right" },
		],
	},
	{
		key: "fontWeight",
		label: "text.font_weight",
		type: "select",
		default: "normal",
		keyframable: false,
		options: [
			{ value: "normal", label: "text.weight_normal" },
			{ value: "bold", label: "text.weight_bold" },
		],
	},
	{
		key: "fontStyle",
		label: "text.font_style",
		type: "select",
		default: "normal",
		keyframable: false,
		options: [
			{ value: "normal", label: "text.style_normal" },
			{ value: "italic", label: "text.style_italic" },
		],
	},
	{
		key: "textDecoration",
		label: "text.text_decoration",
		type: "select",
		default: "none",
		keyframable: false,
		options: [
			{ value: "none", label: "text.decoration_none" },
			{ value: "underline", label: "text.decoration_underline" },
			{ value: "line-through", label: "text.decoration_line_through" },
		],
	},
	{
		key: "letterSpacing",
		label: "text.letter_spacing",
		type: "number",
		default: DEFAULTS.text.letterSpacing,
		min: -100,
		step: 0.1,
	},
	{
		key: "lineHeight",
		label: "text.line_height",
		type: "number",
		default: DEFAULTS.text.lineHeight,
		min: 0.1,
		step: 0.1,
	},
	{
		key: "background.enabled",
		label: "text.background_enabled",
		type: "boolean",
		default: DEFAULTS.text.background.enabled,
		keyframable: false,
	},
	{
		key: "background.color",
		label: "text.background_color",
		type: "color",
		default: DEFAULTS.text.background.color,
		dependencies: [{ param: "background.enabled", equals: true }],
	},
	{
		key: "background.cornerRadius",
		label: "text.background_radius",
		type: "number",
		default: DEFAULTS.text.background.cornerRadius,
		min: CORNER_RADIUS_MIN,
		max: CORNER_RADIUS_MAX,
		step: 1,
		dependencies: [{ param: "background.enabled", equals: true }],
	},
	{
		key: "background.paddingX",
		label: "text.background_padding_x",
		type: "number",
		default: DEFAULTS.text.background.paddingX,
		min: 0,
		step: 1,
		dependencies: [{ param: "background.enabled", equals: true }],
	},
	{
		key: "background.paddingY",
		label: "text.background_padding_y",
		type: "number",
		default: DEFAULTS.text.background.paddingY,
		min: 0,
		step: 1,
		dependencies: [{ param: "background.enabled", equals: true }],
	},
	{
		key: "background.offsetX",
		label: "text.background_offset_x",
		type: "number",
		default: DEFAULTS.text.background.offsetX,
		min: -100_000,
		step: 1,
		dependencies: [{ param: "background.enabled", equals: true }],
	},
	{
		key: "background.offsetY",
		label: "text.background_offset_y",
		type: "number",
		default: DEFAULTS.text.background.offsetY,
		min: -100_000,
		step: 1,
		dependencies: [{ param: "background.enabled", equals: true }],
	},
];

export const elementParamRegistry = new DefinitionRegistry<
	ElementType,
	readonly ElementParamDefinition[]
>("element params");

elementParamRegistry.register("video", [
	...visualElementParams,
	...audioElementParams,
]);
elementParamRegistry.register("image", visualElementParams);
elementParamRegistry.register("text", [
	...textElementParams,
	...visualElementParams,
]);
elementParamRegistry.register("sticker", visualElementParams);
elementParamRegistry.register("gauge", visualElementParams);
elementParamRegistry.register("graphic", visualElementParams);
elementParamRegistry.register("audio", audioElementParams);
elementParamRegistry.register("effect", []);

export function getElementParams({
	element,
}: {
	element: TimelineElement;
}): readonly ElementParamDefinition[] {
	return elementParamRegistry.has(element.type)
		? elementParamRegistry.get(element.type)
		: [];
}

export function getBuiltInElementParams({
	type,
}: {
	type: ElementType;
}): readonly ElementParamDefinition[] {
	return elementParamRegistry.has(type) ? elementParamRegistry.get(type) : [];
}

export function getElementParam({
	element,
	key,
}: {
	element: TimelineElement;
	key: string;
}): ElementParamDefinition | null {
	return (
		getElementParams({ element }).find((param) => param.key === key) ?? null
	);
}

/** Cached set of all keyframable element param keys across all element types. */
let _keyframableParamKeys: Set<string> | null = null;

export function getKeyframableParamKeys(): Set<string> {
	if (_keyframableParamKeys) return _keyframableParamKeys;
	const keys = new Set<string>();
	for (const params of elementParamRegistry.getAll()) {
		for (const p of params) {
			if (p.keyframable !== false && p.type === "number") {
				keys.add(p.key);
			}
		}
	}
	_keyframableParamKeys = keys;
	return keys;
}

/** Invalidate cache when plugin params are added. */
export function invalidateKeyframableParamCache(): void {
	_keyframableParamKeys = null;
}

export function readElementParamValue({
	element,
	param,
}: {
	element: TimelineElement;
	param: ElementParamDefinition;
}): ParamValue | null {
	if (param.read) {
		return param.read({ element });
	}
	return element.params[param.key] ?? param.default;
}

export function writeElementParamValue({
	element,
	param,
	value,
}: {
	element: TimelineElement;
	param: ElementParamDefinition;
	value: ParamValue;
}): TimelineElement {
	if (param.write) {
		return param.write({ element, value });
	}
	return {
		...element,
		params: {
			...element.params,
			[param.key]: value,
		},
	};
}

export function buildElementParamValues({
	element,
}: {
	element: TimelineElement;
}): ParamValues {
	const values: ParamValues = {};
	for (const param of getElementParams({ element })) {
		const value = readElementParamValue({ element, param });
		if (value !== null) {
			values[param.key] = value;
		}
	}
	return values;
}
