import type { TemplateDefinition } from "../types";
import { minimalTextIntroTemplate } from "./intro/minimal-text";
import { outroTemplates } from "./outro";
import { lowerThirdTemplates } from "./lower-thirds";
import { titleCardTemplates } from "./title-cards";
import { textAnimationTemplates } from "./text-animations";

const builtinTemplates: TemplateDefinition[] = [
	// Intro (1)
	minimalTextIntroTemplate,
	// Outro (1)
	...outroTemplates,
	// Lower Third (1)
	...lowerThirdTemplates,
	// Title Card (1)
	...titleCardTemplates,
	// Text Animation (1)
	...textAnimationTemplates,
];

export function getAllBuiltinTemplates(): TemplateDefinition[] {
	return builtinTemplates;
}
