import { injectionDispatcher } from "./dispatcher";
import {
	elementParamRegistry,
	invalidateKeyframableParamCache,
	type ElementParamDefinition,
} from "@/lib/params/registry";

const ELEMENT_TYPES = [
	"video",
	"image",
	"text",
	"sticker",
	"graphic",
	"audio",
	"effect",
] as const;

export function applyPluginParams(): void {
	let changed = false;
	for (const elementType of ELEMENT_TYPES) {
		const additional = injectionDispatcher
			.dispatch("clip.params", { elementType })
			.flatMap((params) => [...params]);
		if (additional.length === 0) continue;

		const existing = elementParamRegistry.has(elementType)
			? elementParamRegistry.get(elementType)
			: [];
		const keys = new Set(existing.map(({ key }) => key));
		const unique = (additional as ElementParamDefinition[]).filter(
			({ key }) => {
				if (keys.has(key)) return false;
				keys.add(key);
				return true;
			},
		);
		if (unique.length === 0) continue;
		changed = true;
		elementParamRegistry.register(elementType, [...existing, ...unique]);
		console.debug(
			`[plugins] added ${unique.length} params to "${elementType}"`,
		);
	}
	if (changed) invalidateKeyframableParamCache();
}
