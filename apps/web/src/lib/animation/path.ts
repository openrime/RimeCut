import type {
	AnimationPath,
	AnimationPropertyPath,
} from "@/lib/animation/types";
import { ANIMATION_PROPERTY_PATHS } from "./types";
import { isEffectParamPath } from "./effect-param-channel";
import { isGraphicParamPath } from "./graphic-param-channel";
import { isMaskParamPath } from "./mask-param-channel";
import { getKeyframableParamKeys } from "@/lib/params/registry";

const ANIMATION_PROPERTY_PATH_SET = new Set<string>(ANIMATION_PROPERTY_PATHS);

export function isAnimationPropertyPath(
	propertyPath: string,
): propertyPath is AnimationPropertyPath {
	return ANIMATION_PROPERTY_PATH_SET.has(propertyPath);
}

export function isAnimationPath(
	propertyPath: string,
): propertyPath is AnimationPath {
	return (
		propertyPath === "retime.speed" ||
		isAnimationPropertyPath(propertyPath) ||
		isGraphicParamPath(propertyPath) ||
		isEffectParamPath(propertyPath) ||
		isMaskParamPath(propertyPath) ||
		getKeyframableParamKeys().has(propertyPath)
	);
}
