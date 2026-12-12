import type {
	TScene,
	TimelineElement,
	TimelineTrack,
} from "@/lib/timeline/types";
import type {
	TemplateParamDefinition,
	TemplateParamValue,
	ParamBinding,
	BindingTarget,
	BindingValidationResult,
} from "./types";

export class ParamResolver {
	applyParams(
		scene: TScene,
		paramDefs: TemplateParamDefinition[],
		values: Record<string, TemplateParamValue>,
	): TScene {
		const resolved = structuredClone(scene);

		for (const paramDef of paramDefs) {
			const value = values[paramDef.key] ?? paramDef.default;
			for (const binding of paramDef.bindings) {
				this.applyBinding(resolved, binding, value);
			}
		}

		return resolved;
	}

	validateBindings(
		scene: TScene,
		paramDefs: TemplateParamDefinition[],
	): BindingValidationResult[] {
		const results: BindingValidationResult[] = [];

		for (const paramDef of paramDefs) {
			for (let i = 0; i < paramDef.bindings.length; i++) {
				const binding = paramDef.bindings[i];
				const result = this.validateBinding(scene, binding, paramDef.key, i);
				results.push(result);
			}
		}

		return results;
	}

	private applyBinding(
		scene: TScene,
		binding: ParamBinding,
		value: TemplateParamValue,
	): void {
		const { target } = binding;

		switch (target.type) {
			case "element-prop": {
				const element = findElementInScene(scene, target.elementId);
				if (element) {
					setNestedProp(
						element as unknown as Record<string, unknown>,
						target.path,
						value,
					);
				}
				break;
			}
			case "effect-param": {
				const element = findElementInScene(scene, target.elementId);
				if (element && "effects" in element && element.effects) {
					const effect = element.effects.find((e) => e.id === target.effectId);
					if (effect) {
						if (!effect.params) {
							effect.params = {};
						}
						effect.params[target.paramKey] = value;
					}
				}
				break;
			}
			case "track-prop": {
				const track = findTrackInScene(scene, target.trackId);
				if (track) {
					setNestedProp(
						track as unknown as Record<string, unknown>,
						target.path,
						value,
					);
				}
				break;
			}
			case "scene-prop": {
				setNestedProp(
					scene as unknown as Record<string, unknown>,
					target.path,
					value,
				);
				break;
			}
		}
	}

	private validateBinding(
		scene: TScene,
		binding: ParamBinding,
		paramKey: string,
		bindingIndex: number,
	): BindingValidationResult {
		const { target } = binding;
		const base = { paramKey, bindingIndex, target };

		switch (target.type) {
			case "element-prop": {
				const element = findElementInScene(scene, target.elementId);
				if (!element) {
					return {
						...base,
						valid: false,
						error: `Element "${target.elementId}" not found`,
					};
				}
				return { ...base, valid: true };
			}
			case "effect-param": {
				const element = findElementInScene(scene, target.elementId);
				if (!element) {
					return {
						...base,
						valid: false,
						error: `Element "${target.elementId}" not found`,
					};
				}
				if (!("effects" in element) || !element.effects) {
					return {
						...base,
						valid: false,
						error: `Element "${target.elementId}" has no effects`,
					};
				}
				const effect = element.effects.find((e) => e.id === target.effectId);
				if (!effect) {
					return {
						...base,
						valid: false,
						error: `Effect "${target.effectId}" not found on element "${target.elementId}"`,
					};
				}
				return { ...base, valid: true };
			}
			case "track-prop": {
				const track = findTrackInScene(scene, target.trackId);
				if (!track) {
					return {
						...base,
						valid: false,
						error: `Track "${target.trackId}" not found`,
					};
				}
				return { ...base, valid: true };
			}
			case "scene-prop": {
				return { ...base, valid: true };
			}
		}
	}
}

// ---------------------------------------------------------------------------
// Utility functions
// ---------------------------------------------------------------------------

export function findElementInScene(
	scene: TScene,
	elementId: string,
): TimelineElement | null {
	for (const track of getAllTracks(scene)) {
		const element = track.elements.find(
			(el: TimelineElement) => el.id === elementId,
		);
		if (element) return element;
	}
	return null;
}

export function findTrackInScene(
	scene: TScene,
	trackId: string,
): TimelineTrack | null {
	for (const track of getAllTracks(scene)) {
		if (track.id === trackId) return track;
	}
	return null;
}

function getAllTracks(scene: TScene): TimelineTrack[] {
	const tracks: TimelineTrack[] = [];
	tracks.push(scene.tracks.main);
	tracks.push(...scene.tracks.overlay);
	tracks.push(...scene.tracks.audio);
	return tracks;
}

export function setNestedProp(
	obj: Record<string, unknown>,
	dotPath: string,
	value: unknown,
): void {
	const parts = dotPath.split(".");
	let current: Record<string, unknown> = obj;

	for (let i = 0; i < parts.length - 1; i++) {
		const key = parts[i];
		if (current[key] == null || typeof current[key] !== "object") {
			current[key] = {};
		}
		current = current[key] as Record<string, unknown>;
	}

	const lastKey = parts[parts.length - 1];
	current[lastKey] = value;
}

export function getNestedProp(
	obj: Record<string, unknown>,
	dotPath: string,
): unknown {
	const parts = dotPath.split(".");
	let current: unknown = obj;

	for (const part of parts) {
		if (current == null || typeof current !== "object") {
			return undefined;
		}
		current = (current as Record<string, unknown>)[part];
	}

	return current;
}
