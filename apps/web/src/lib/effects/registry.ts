import { DefinitionRegistry } from "@/lib/registry";
import type { EffectDefinition } from "@/lib/effects/types";

export class EffectsRegistry extends DefinitionRegistry<
	string,
	EffectDefinition
> {
	constructor() {
		super("effect");
	}

	getDiscoverable(): EffectDefinition[] {
		return this.getAll().filter(
			(definition) => definition.discoverable !== false,
		);
	}
}

export const effectsRegistry = new EffectsRegistry();
