import type { EffectPass } from "@/lib/effects/types";
import type {
	FrameDescriptor,
	LayerDescriptor,
	TextureUploadDescriptor,
} from "./types";

/**
 * One host surface's texture-id view. `.id` fields in `textures` are rewritten
 * with `prefix`, so a surface's uploads never share a compositor texture-store
 * name with another surface preparing the same occurrence.
 */
export interface TextureIdScope {
	readonly textures: TextureUploadDescriptor[];
	readonly textureIds: string[];
	readonly rewriteId: (id: string) => string;
	readonly rewritePass: <T extends object>(pass: T) => T;
	readonly rewritePasses: <T extends object>(passes: readonly T[]) => T[];
	readonly rewritePassGroups: <T extends object>(groups: T[][]) => T[][];
}

export function scopeTextureIds(
	textures: readonly TextureUploadDescriptor[],
	prefix: string,
): TextureIdScope {
	const ids = new Map(textures.map(({ id }) => [id, `${prefix}${id}`]));
	const rewriteId = (id: string) => ids.get(id) ?? id;
	// Pass records arrive both typed (`EffectPass`) and as loose wire records;
	// narrow each field so the same rewrite works on either representation.
	const rewritePass = <T extends object>(pass: T): T => {
		const updates: Record<string, unknown> = {};
		if ("auxTextureId" in pass && typeof pass.auxTextureId === "string") {
			const auxTextureId = ids.get(pass.auxTextureId);
			if (auxTextureId) updates.auxTextureId = auxTextureId;
		}
		if ("lut3dAssetId" in pass && typeof pass.lut3dAssetId === "string") {
			updates.lut3dAssetId = rewriteId(pass.lut3dAssetId);
		}
		if (Object.keys(updates).length === 0) return pass;
		return { ...pass, ...updates };
	};
	const rewritePasses = <T extends object>(passes: readonly T[]): T[] =>
		passes.map(rewritePass);
	const rewritePassGroups = <T extends object>(groups: T[][]): T[][] =>
		groups.map(rewritePasses);
	const scopedTextures = textures.map(
		(texture): TextureUploadDescriptor => ({
			...texture,
			id: rewriteId(texture.id),
		}),
	);
	return {
		textures: scopedTextures,
		textureIds: scopedTextures.map(({ id }) => id),
		rewriteId,
		rewritePass,
		rewritePasses,
		rewritePassGroups,
	};
}

export function namespaceIndependentFrame(
	frame: FrameDescriptor,
	textures: TextureUploadDescriptor[],
	prefix: string,
	options?: {
		/**
		 * Additional per-pass rewrite composed after the texture rewrite (for
		 * example scoping provider-owned pass namespaces and readback ids to
		 * one surface).
		 */
		readonly transformPass?: (pass: EffectPass) => EffectPass;
	},
): {
	frame: FrameDescriptor;
	textures: TextureUploadDescriptor[];
	textureIds: string[];
} {
	const scope = scopeTextureIds(textures, prefix);
	const { rewriteId } = scope;
	const transformPass = options?.transformPass;
	const rewritePass = (pass: EffectPass) =>
		transformPass
			? transformPass(scope.rewritePass(pass))
			: scope.rewritePass(pass);
	const rewritePasses = (passes: readonly EffectPass[]) =>
		passes.map(rewritePass);
	const rewritePassGroups = (groups: EffectPass[][]) =>
		groups.map(rewritePasses);
	const rewriteLayer = (layer: LayerDescriptor): LayerDescriptor => {
		const rewritten = {
			...layer,
			textureId: rewriteId(layer.textureId),
			effectPassGroups: rewritePassGroups(layer.effectPassGroups),
			masks: (layer.masks ?? []).map((mask) => ({
				...mask,
				textureId: rewriteId(mask.textureId),
			})),
			...(layer.globe
				? {
						globe: {
							...layer.globe,
							sourceKey: layer.globe.sourceScope
								? layer.globe.sourceKey
								: `${prefix}${layer.globe.sourceKey}`,
							source: rewriteLayer({ ...layer.globe.source, type: "layer" }),
						},
					}
				: {}),
		};
		return layer.preTransformPasses
			? {
					...rewritten,
					preTransformPasses: rewritePasses(layer.preTransformPasses),
				}
			: rewritten;
	};

	const namespacedFrame: FrameDescriptor = {
		...frame,
		items: frame.items.map((item) => {
			if (item.type === "transition") {
				return {
					...item,
					layerA: rewriteLayer(item.layerA),
					layerB: rewriteLayer(item.layerB),
				};
			}
			if (item.type === "sceneEffect") {
				return {
					...item,
					effectPassGroups: rewritePassGroups(item.effectPassGroups),
					masks: (item.masks ?? []).map((mask) => ({
						...mask,
						textureId: rewriteId(mask.textureId),
					})),
				};
			}
			return rewriteLayer(item);
		}),
	};
	return {
		frame: namespacedFrame,
		textures: scope.textures,
		textureIds: scope.textureIds,
	};
}

/**
 * Surface-scope a provider pass's owned identity: its declared GPU resource
 * namespace and the flat readback id it returns. Both strings are chosen by the
 * provider and would otherwise be identical on two surfaces preparing the same
 * occurrence, so one surface's capture state would overwrite and feed the
 * other's. Providers keep seeing their own strings: the host strips the scope
 * from readbacks before handing them back. Generic over the record shape so
 * typed frame passes and loose wire passes share one implementation.
 */
export function scopePassIdentity<T extends object>(
	pass: T,
	prefix: string,
): T {
	const updates: Record<string, unknown> = {};
	if (
		"namespace" in pass &&
		typeof pass.namespace === "string" &&
		pass.namespace
	) {
		updates.namespace = `${prefix}${pass.namespace}`;
	}
	if ("readback" in pass) {
		const readback = pass.readback;
		if (
			typeof readback === "object" &&
			readback !== null &&
			"id" in readback &&
			typeof readback.id === "string"
		) {
			updates.readback = { ...readback, id: `${prefix}${readback.id}` };
		}
	}
	if (Object.keys(updates).length === 0) return pass;
	return { ...pass, ...updates };
}
