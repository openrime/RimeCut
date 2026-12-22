import type { EffectPass } from "@/lib/effects/types";
import type { FrameDescriptor, LayerDescriptor } from "./types";

function addPassShaders(
	passes: readonly EffectPass[] | undefined,
	shaders: Set<string>,
): void {
	if (!passes) return;
	for (const pass of passes) {
		if (typeof pass.shader === "string" && pass.shader.length > 0) {
			shaders.add(pass.shader);
		}
	}
}

function addLayerShaders(layer: LayerDescriptor, shaders: Set<string>): void {
	addPassShaders(layer.preTransformPasses, shaders);
	for (const group of layer.effectPassGroups) {
		addPassShaders(group, shaders);
	}
	if (layer.globe) {
		addLayerShaders(layer.globe.source, shaders);
	}
}

/** Collect every pass shader ID referenced anywhere inside a frame descriptor. */
export function collectFramePassShaders(frame: FrameDescriptor): Set<string> {
	const shaders = new Set<string>();
	for (const item of frame.items) {
		if (item.type === "layer") {
			addLayerShaders(item, shaders);
			continue;
		}
		if (item.type === "sceneEffect") {
			for (const group of item.effectPassGroups) {
				addPassShaders(group, shaders);
			}
			continue;
		}
		if (item.type === "transition") {
			addLayerShaders(item.layerA, shaders);
			addLayerShaders(item.layerB, shaders);
		}
	}
	return shaders;
}
