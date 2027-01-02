import type { EffectPass } from "@/lib/effects/types";
import type {
	FrameDescriptor,
	LayerDescriptor,
	LayerMaskDescriptor,
} from "./types";

export function passRequiresUniqueSubmission(pass: EffectPass): boolean {
	return (
		pass.readback !== undefined ||
		pass.op === "readback" ||
		(pass.resources !== undefined && pass.resources.length > 0) ||
		pass.captureId !== undefined
	);
}

export function layerHasShaderPasses(layer: LayerDescriptor): boolean {
	return (
		(layer.preTransformPasses?.length ?? 0) > 0 ||
		layer.effectPassGroups.some((group) => group.length > 0) ||
		(layer.globe ? layerHasShaderPasses(layer.globe.source) : false)
	);
}

export function layerRequiresUniqueSubmission(layer: LayerDescriptor): boolean {
	return (
		(layer.preTransformPasses?.some(passRequiresUniqueSubmission) ?? false) ||
		layer.effectPassGroups.some((group) =>
			group.some(passRequiresUniqueSubmission),
		) ||
		(layer.globe ? layerRequiresUniqueSubmission(layer.globe.source) : false)
	);
}

export function frameHasShaderPasses(frame: FrameDescriptor): boolean {
	return frame.items.some((item) => {
		if (item.type === "sceneEffect") return true;
		if (item.type === "layer") return layerHasShaderPasses(item);
		return (
			layerHasShaderPasses(item.layerA) || layerHasShaderPasses(item.layerB)
		);
	});
}

export function frameRequiresUniqueSubmission(frame: FrameDescriptor): boolean {
	return frame.items.some((item) => {
		if (item.type === "sceneEffect") {
			return item.effectPassGroups.some((group) =>
				group.some(passRequiresUniqueSubmission),
			);
		}
		if (item.type === "layer") return layerRequiresUniqueSubmission(item);
		return (
			layerRequiresUniqueSubmission(item.layerA) ||
			layerRequiresUniqueSubmission(item.layerB)
		);
	});
}

export interface CompositorFrameKey {
	readonly width: number;
	readonly height: number;
	readonly clear: FrameDescriptor["clear"];
	readonly items: FrameDescriptor["items"];
	readonly time?: number;
}

/**
 * Build a backend-neutral structural key for compositor frame deduplication.
 *
 * Shared by both `WasmCompositor` and `NativeCompositor` so composition FPS
 * accounting and duplicate-frame short-circuiting obey one consistent rule:
 * - Returns `null` when any pass requires a unique submission (readbacks,
 *   persistent program resources, or output-tap captures).
 * - Omits monotonic `frameIndex` so repeated ticks of an identical scene/time
 *   deduplicate cleanly.
 * - Includes `time` only when shader passes are present.
 */
export function buildCompositorFrameKey(
	frame: FrameDescriptor,
): CompositorFrameKey | null {
	if (frameRequiresUniqueSubmission(frame)) return null;
	return frameHasShaderPasses(frame)
		? {
				width: frame.width,
				height: frame.height,
				clear: frame.clear,
				items: frame.items,
				time: frame.time,
			}
		: {
				width: frame.width,
				height: frame.height,
				clear: frame.clear,
				items: frame.items,
			};
}

function passesHaveMissingTexture(
	passes: readonly EffectPass[] | undefined,
	hasTexture: (textureId: string) => boolean,
): boolean {
	if (!passes) return false;
	for (const pass of passes) {
		if (pass.auxTextureId && !hasTexture(pass.auxTextureId)) return true;
	}
	return false;
}

function masksHaveMissingTexture(
	masks: readonly LayerMaskDescriptor[] | undefined,
	hasTexture: (textureId: string) => boolean,
): boolean {
	if (!masks) return false;
	for (const mask of masks) {
		if (!hasTexture(mask.textureId)) return true;
	}
	return false;
}

function layerHasMissingTexture(
	layer: LayerDescriptor,
	hasTexture: (textureId: string) => boolean,
): boolean {
	if (!layer.motion && !hasTexture(layer.textureId)) return true;
	if (masksHaveMissingTexture(layer.masks, hasTexture)) return true;
	if (passesHaveMissingTexture(layer.preTransformPasses, hasTexture)) {
		return true;
	}
	for (const group of layer.effectPassGroups) {
		if (passesHaveMissingTexture(group, hasTexture)) return true;
	}
	if (layer.globe && layerHasMissingTexture(layer.globe.source, hasTexture)) {
		return true;
	}
	return false;
}

/**
 * Returns true if any texture ID referenced by `frame` (layer source, masks,
 * pass `auxTextureId`, or nested globe source) is absent from `hasTexture`.
 * Procedural motion gauges have no source texture and are exempt.
 */
export function hasMissingFrameTextures(
	frame: FrameDescriptor,
	hasTexture: (textureId: string) => boolean,
): boolean {
	for (const item of frame.items) {
		if (item.type === "layer") {
			if (layerHasMissingTexture(item, hasTexture)) return true;
			continue;
		}
		if (item.type === "transition") {
			if (
				layerHasMissingTexture(item.layerA, hasTexture) ||
				layerHasMissingTexture(item.layerB, hasTexture)
			) {
				return true;
			}
			continue;
		}
		if (masksHaveMissingTexture(item.masks, hasTexture)) return true;
		for (const group of item.effectPassGroups) {
			if (passesHaveMissingTexture(group, hasTexture)) return true;
		}
	}
	return false;
}

function rewritePassList(
	passes: readonly EffectPass[] | undefined,
	resolveTextureId: (textureId: string) => string | undefined,
): EffectPass[] | undefined {
	if (!passes) return undefined;
	let changed = false;
	const mapped = passes.map((pass) => {
		if (typeof pass.auxTextureId !== "string") return pass;
		const mappedId = resolveTextureId(pass.auxTextureId);
		if (!mappedId || mappedId === pass.auxTextureId) return pass;
		changed = true;
		return { ...pass, auxTextureId: mappedId };
	});
	return changed ? mapped : (passes as EffectPass[]);
}

function rewritePassGroups(
	groups: EffectPass[][],
	resolveTextureId: (textureId: string) => string | undefined,
): EffectPass[][] {
	let changed = false;
	const mapped = groups.map((group) => {
		const next = rewritePassList(group, resolveTextureId) ?? group;
		if (next !== group) changed = true;
		return next;
	});
	return changed ? mapped : groups;
}

function rewriteMasks(
	masks: LayerMaskDescriptor[] | undefined,
	resolveTextureId: (textureId: string) => string | undefined,
): LayerMaskDescriptor[] | undefined {
	if (!masks) return masks;
	let changed = false;
	const mapped = masks.map((mask) => {
		const mappedId = resolveTextureId(mask.textureId);
		if (!mappedId || mappedId === mask.textureId) return mask;
		changed = true;
		return { ...mask, textureId: mappedId };
	});
	return changed ? mapped : masks;
}

function rewriteLayerTextureIds(
	layer: LayerDescriptor,
	resolveTextureId: (textureId: string) => string | undefined,
): LayerDescriptor {
	const mappedId = resolveTextureId(layer.textureId);
	const nextTextureId =
		mappedId && mappedId !== layer.textureId ? mappedId : layer.textureId;
	const nextPreTransform = rewritePassList(
		layer.preTransformPasses,
		resolveTextureId,
	);
	const nextEffectGroups = rewritePassGroups(
		layer.effectPassGroups,
		resolveTextureId,
	);
	const nextMasks = rewriteMasks(layer.masks, resolveTextureId);
	const nextGlobe = layer.globe
		? (() => {
				const source = rewriteLayerTextureIds(
					layer.globe.source,
					resolveTextureId,
				);
				return source === layer.globe.source
					? layer.globe
					: { ...layer.globe, source };
			})()
		: undefined;
	if (
		nextTextureId === layer.textureId &&
		nextPreTransform === layer.preTransformPasses &&
		nextEffectGroups === layer.effectPassGroups &&
		nextMasks === layer.masks &&
		nextGlobe === layer.globe
	) {
		return layer;
	}
	return {
		...layer,
		textureId: nextTextureId,
		...(layer.preTransformPasses !== undefined
			? { preTransformPasses: nextPreTransform }
			: {}),
		effectPassGroups: nextEffectGroups,
		...(layer.masks !== undefined ? { masks: nextMasks } : {}),
		...(layer.globe ? { globe: nextGlobe } : {}),
	};
}

/**
 * Rewrite texture IDs across every layer, transition, scene effect, mask list,
 * pass `auxTextureId`, and nested globe source. Preserves object identity when
 * no referenced texture ID changes.
 */
export function rewriteFrameTextureIds(
	frame: FrameDescriptor,
	resolveTextureId: (textureId: string) => string | undefined,
): FrameDescriptor {
	let changed = false;
	const items = frame.items.map((item) => {
		if (item.type === "layer") {
			const next = rewriteLayerTextureIds(item, resolveTextureId);
			if (next !== item) changed = true;
			return next;
		}
		if (item.type === "transition") {
			const layerA = rewriteLayerTextureIds(item.layerA, resolveTextureId);
			const layerB = rewriteLayerTextureIds(item.layerB, resolveTextureId);
			if (layerA === item.layerA && layerB === item.layerB) return item;
			changed = true;
			return { ...item, layerA, layerB };
		}
		const masks = rewriteMasks(item.masks, resolveTextureId);
		const effectPassGroups = rewritePassGroups(
			item.effectPassGroups,
			resolveTextureId,
		);
		if (masks === item.masks && effectPassGroups === item.effectPassGroups) {
			return item;
		}
		changed = true;
		return {
			...item,
			effectPassGroups,
			...(item.masks !== undefined ? { masks } : {}),
		};
	});
	return changed ? { ...frame, items } : frame;
}
