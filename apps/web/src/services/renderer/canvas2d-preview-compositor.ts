import type { BlendMode } from "@/lib/rendering";
import { createOffscreenCanvas } from "./canvas-utils";
import type {
	FrameDescriptor,
	LayerDescriptor,
	LayerMaskDescriptor,
	QuadTransformDescriptor,
	TextureUploadDescriptor,
} from "./compositor/types";

export type Canvas2dRenderContext =
	| CanvasRenderingContext2D
	| OffscreenCanvasRenderingContext2D;

type CanvasSurface = OffscreenCanvas | HTMLCanvasElement;

type CachedRenderedTexture = {
	readonly canvas: CanvasSurface;
	contentHash: string;
};

/**
 * A capability the CPU fallback could not reproduce. Diagnostics are deduped
 * for the lifetime of one compositor instance: a caller may receive the same
 * limitation only once, never once per frame.
 */
export type Canvas2dDiagnostic = {
	readonly code: string;
	readonly message: string;
};

export type Canvas2dRenderResult = {
	/** True when at least one layer contributed pixels to the frame. */
	readonly drew: boolean;
	/** Diagnostics observed for the first time by this compositor instance. */
	readonly diagnostics: readonly Canvas2dDiagnostic[];
};

/**
 * CPU fallback for previews on WebViews without WebGPU.
 *
 * Layers are consumed exactly as Rust emitted them: final quad transforms,
 * transition progress, full-canvas rasterized text/graphics/CSS, and
 * full-canvas mask textures. Nothing here re-evaluates timing, geometry,
 * domains or layer ownership.
 *
 * Supported baselines: decoded video/image/sticker textures, already
 * rasterized text/graphic/CSS textures, premultiplied cross-dissolve,
 * layer opacity, layer blend modes and masks (destination-in /
 * destination-out on an isolated surface, with Canvas-filter feather
 * approximation).
 *
 * Not supported: GPU effect passes, provider pre-transform shaders, scene
 * effect layers, non-cross-dissolve shaders, native texture handles, and
 * globe projection. Those are skipped or approximated explicitly through
 * {@link Canvas2dDiagnostic} — never reported as parity.
 *
 * Scratch surfaces (three full-frame canvases) are cached per instance and
 * re-used across layers and frames. They are released by {@link dispose}.
 */
export class Canvas2dPreviewCompositor {
	private readonly renderedTextures = new Map<string, CachedRenderedTexture>();
	private readonly texturesById = new Map<string, TextureUploadDescriptor>();
	private readonly scratchSurfaces: CanvasSurface[] = [];
	private readonly emittedDiagnostics = new Set<string>();
	private scratchWidth = 0;
	private scratchHeight = 0;
	private disposed = false;

	render({
		frame,
		textures,
		context,
	}: {
		frame: FrameDescriptor;
		textures: readonly TextureUploadDescriptor[];
		context: Canvas2dRenderContext;
	}): Canvas2dRenderResult {
		if (this.disposed) {
			throw new Error("Canvas2dPreviewCompositor.render after dispose()");
		}
		const diagnostics: Canvas2dDiagnostic[] = [];
		this.texturesById.clear();
		for (const texture of textures) this.texturesById.set(texture.id, texture);

		context.save();
		context.setTransform(1, 0, 0, 1, 0, 0);
		context.globalAlpha = 1;
		context.globalCompositeOperation = "source-over";
		context.filter = "none";
		context.clearRect(0, 0, frame.width, frame.height);
		context.fillStyle = toCssColor(frame.clear.color);
		context.fillRect(0, 0, frame.width, frame.height);
		context.restore();

		if (frame.width <= 0 || frame.height <= 0) {
			this.evictRenderedTextures(frame);
			return { drew: false, diagnostics };
		}

		let drew = false;
		for (const item of frame.items) {
			switch (item.type) {
				case "layer": {
					if (this.drawLayerItem(item, context, frame, diagnostics)) {
						drew = true;
					}
					break;
				}
				case "transition": {
					if (this.drawTransitionItem(item, context, frame, diagnostics)) {
						drew = true;
					}
					break;
				}
				case "sceneEffect": {
					this.report(
						diagnostics,
						"canvas2d-scene-effect-unsupported",
						"scene-effect",
						"Canvas2D fallback omitted a GPU scene-effect layer",
					);
					break;
				}
				default: {
					const exhaustive: never = item;
					return exhaustive;
				}
			}
		}

		this.evictRenderedTextures(frame);
		return { drew, diagnostics };
	}

	/**
	 * Releases cached rasterized textures and scratch surfaces. Call when the
	 * owning preview/surface is destroyed; a disposed compositor may not be
	 * rendered again.
	 */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		for (const cached of this.renderedTextures.values()) {
			releaseCanvas(cached.canvas);
		}
		this.renderedTextures.clear();
		this.texturesById.clear();
		this.releaseScratchSurfaces();
		this.emittedDiagnostics.clear();
	}

	private drawLayerItem(
		layer: LayerDescriptor,
		context: Canvas2dRenderContext,
		frame: FrameDescriptor,
		diagnostics: Canvas2dDiagnostic[],
	): boolean {
		this.reportLayerCapabilities(layer, diagnostics);
		const source = this.resolveTexture(layer.textureId, diagnostics, "layer");
		if (!source) return false;

		if (!(layer.masks ?? []).length) {
			drawLayer({
				context,
				source,
				transform: layer.transform,
				opacity: layer.opacity,
				blendMode: layer.blendMode,
			});
			return true;
		}

		const surface = this.acquireScratch(0, frame);
		const scratchContext = get2dContext(surface);
		if (!scratchContext) {
			this.report(
				diagnostics,
				"canvas2d-mask-surface-unavailable",
				layer.textureId,
				`Canvas2D fallback could not allocate a mask surface for ${layer.textureId}; layer drawn unmasked`,
			);
			drawLayer({
				context,
				source,
				transform: layer.transform,
				opacity: layer.opacity,
				blendMode: layer.blendMode,
			});
			return true;
		}
		clearSurface(scratchContext, frame);
		drawLayer({
			context: scratchContext,
			source,
			transform: layer.transform,
			opacity: layer.opacity,
			blendMode: "normal",
		});
		const masked = this.applyMask(
			scratchContext,
			layer.masks ?? [],
			frame,
			diagnostics,
			"layer",
		);
		if (!masked) return false;
		// The scratch surface already carries layer opacity and mask coverage;
		// applying blend mode once here keeps both from being applied twice.
		drawSurface({
			context,
			surface,
			frame,
			opacity: 1,
			blendMode: layer.blendMode,
		});
		return true;
	}

	private drawTransitionItem(
		item: Extract<FrameDescriptor["items"][number], { type: "transition" }>,
		context: Canvas2dRenderContext,
		frame: FrameDescriptor,
		diagnostics: Canvas2dDiagnostic[],
	): boolean {
		if (item.shader !== "cross-dissolve") {
			this.report(
				diagnostics,
				"canvas2d-transition-shader-unsupported",
				item.shader,
				`Canvas2D fallback approximated transition shader ${item.shader} with a cross-dissolve`,
			);
		}
		this.reportLayerCapabilities(item.layerA, diagnostics);
		this.reportLayerCapabilities(item.layerB, diagnostics);

		const progress = clamp01(item.progress);
		const surfaceA = this.acquireScratch(0, frame);
		const surfaceB = this.acquireScratch(1, frame);
		const contextA = get2dContext(surfaceA);
		const contextB = get2dContext(surfaceB);
		if (!contextA || !contextB) {
			this.report(
				diagnostics,
				"canvas2d-transition-surface-unavailable",
				item.shader,
				"Canvas2D fallback could not allocate isolated transition surfaces; transition omitted",
			);
			return false;
		}
		clearSurface(contextA, frame);
		clearSurface(contextB, frame);

		const drewA = this.renderTransitionSide({
			context: contextA,
			layer: item.layerA,
			opacity: (1 - progress) * item.layerA.opacity,
			frame,
			diagnostics,
		});
		const drewB = this.renderTransitionSide({
			context: contextB,
			layer: item.layerB,
			opacity: progress * item.layerB.opacity,
			frame,
			diagnostics,
		});
		if (!drewA && !drewB) return false;

		// Premultiplied cross-dissolve: out = A * (1 - p) + B * p. Additive
		// assembly keeps alpha coverage correct for transparent textures; two
		// source-over fades would darken opaque frames.
		if (drewA && drewB) {
			contextA.save();
			contextA.setTransform(1, 0, 0, 1, 0, 0);
			contextA.globalAlpha = 1;
			contextA.filter = "none";
			contextA.globalCompositeOperation = "lighter";
			contextA.drawImage(surfaceB, 0, 0, frame.width, frame.height);
			contextA.restore();
		}
		const mixed = drewA ? surfaceA : surfaceB;
		drawSurface({
			context,
			surface: mixed,
			frame,
			opacity: 1,
			blendMode: "normal",
		});
		return true;
	}

	private renderTransitionSide({
		context,
		layer,
		opacity,
		frame,
		diagnostics,
	}: {
		context: Canvas2dRenderContext;
		layer: LayerDescriptor;
		opacity: number;
		frame: FrameDescriptor;
		diagnostics: Canvas2dDiagnostic[];
	}): boolean {
		const source = this.resolveTexture(
			layer.textureId,
			diagnostics,
			"transition",
		);
		if (!source) return false;
		drawLayer({
			context,
			source,
			transform: layer.transform,
			opacity,
			blendMode: "normal",
		});
		if (!(layer.masks ?? []).length) return true;
		return this.applyMask(
			context,
			layer.masks ?? [],
			frame,
			diagnostics,
			"transition",
		);
	}

	private reportLayerCapabilities(
		layer: LayerDescriptor,
		diagnostics: Canvas2dDiagnostic[],
	): void {
		if (hasEffectPasses(layer.effectPassGroups)) {
			this.report(
				diagnostics,
				"canvas2d-effect-passes-unsupported",
				layer.textureId,
				`Canvas2D fallback omitted GPU effect passes for ${layer.textureId}`,
			);
		}
		if (layer.preTransformPasses && layer.preTransformPasses.length > 0) {
			this.report(
				diagnostics,
				"canvas2d-pre-transform-unsupported",
				layer.textureId,
				`Canvas2D fallback omitted provider pre-transform shaders for ${layer.textureId}`,
			);
		}
	}

	private applyMask(
		context: Canvas2dRenderContext,
		masks: LayerMaskDescriptor[],
		frame: FrameDescriptor,
		diagnostics: Canvas2dDiagnostic[],
		_usage: "layer" | "transition",
	): boolean {
		const maskSurface = this.acquireScratch(2, frame);
		const maskContext = get2dContext(maskSurface);
		if (!maskContext) return false;
		const union = new Uint8ClampedArray(frame.width * frame.height);
		for (const mask of masks) {
			const source = this.resolveTexture(mask.textureId, diagnostics, "mask");
			if (!source) return false;
			clearSurface(maskContext, frame);
			maskContext.save();
			maskContext.setTransform(1, 0, 0, 1, 0, 0);
			maskContext.globalAlpha = 1;
			const feather = Number.isFinite(mask.feather)
				? Math.max(0, mask.feather)
				: 0;
			if (feather > 0) {
				if ("filter" in maskContext) {
					maskContext.filter = `blur(${feather / 2}px)`;
					this.report(
						diagnostics,
						"canvas2d-mask-feather-approximated",
						mask.textureId,
						"Canvas2D fallback approximated " +
							feather +
							"px mask feather with a Canvas blur filter",
					);
				} else {
					this.report(
						diagnostics,
						"canvas2d-mask-feather-unsupported",
						mask.textureId,
						"Canvas2D fallback dropped " +
							feather +
							"px mask feather: Canvas filter is unavailable",
					);
				}
			}
			maskContext.drawImage(source, 0, 0, frame.width, frame.height);
			maskContext.restore();
			const pixels = maskContext.getImageData(
				0,
				0,
				frame.width,
				frame.height,
			).data;
			for (let index = 0; index < union.length; index++) {
				const alpha = pixels[index * 4 + 3];
				const coverage = mask.inverted ? 255 - alpha : alpha;
				if (coverage > union[index]) union[index] = coverage;
			}
		}
		const unionImage = maskContext.createImageData(frame.width, frame.height);
		for (let index = 0; index < union.length; index++) {
			const pixel = index * 4;
			unionImage.data[pixel] = 255;
			unionImage.data[pixel + 1] = 255;
			unionImage.data[pixel + 2] = 255;
			unionImage.data[pixel + 3] = union[index];
		}
		maskContext.putImageData(unionImage, 0, 0);
		context.save();
		context.setTransform(1, 0, 0, 1, 0, 0);
		context.globalAlpha = 1;
		context.globalCompositeOperation = "destination-in";
		context.drawImage(maskSurface, 0, 0, frame.width, frame.height);
		context.restore();
		return true;
	}

	private resolveTexture(
		textureId: string,
		diagnostics: Canvas2dDiagnostic[],
		usage: "layer" | "transition" | "mask",
	): CanvasImageSource | null {
		const texture = this.texturesById.get(textureId);
		if (!texture) {
			this.report(
				diagnostics,
				"canvas2d-texture-unavailable",
				`${usage}:${textureId}`,
				`Canvas2D fallback omitted ${usage} (${textureId}): texture was not provided`,
			);
			return null;
		}

		switch (texture.kind) {
			case "external":
			case "placeholder":
			case "video-frame":
				return texture.source;
			case "rendered": {
				const cached = this.ensureRenderedTexture(texture, diagnostics);
				return cached ? cached.canvas : null;
			}
			case "native-texture":
				this.report(
					diagnostics,
					"canvas2d-native-texture-unsupported",
					`${usage}:${textureId}`,
					`Canvas2D fallback omitted ${usage} (${textureId}): native texture handles are not readable by a 2D context`,
				);
				return null;
			case "lut3d":
				// LUT payloads never rasterize through Canvas2D; the effect
				// pipeline consumes them as 3D textures on the GPU path.
				return null;
			default: {
				const exhaustive: never = texture;
				return exhaustive;
			}
		}
	}

	private ensureRenderedTexture(
		texture: Extract<TextureUploadDescriptor, { kind: "rendered" }>,
		diagnostics: Canvas2dDiagnostic[],
	): CachedRenderedTexture | null {
		let cached = this.renderedTextures.get(texture.id);
		if (
			!cached ||
			cached.canvas.width !== texture.width ||
			cached.canvas.height !== texture.height
		) {
			if (cached) releaseCanvas(cached.canvas);
			cached = {
				canvas: createOffscreenCanvas({
					width: texture.width,
					height: texture.height,
				}),
				contentHash: "",
			};
			this.renderedTextures.set(texture.id, cached);
		}
		if (cached.contentHash !== texture.contentHash) {
			const context = get2dContext(cached.canvas);
			if (!context) {
				releaseCanvas(cached.canvas);
				this.renderedTextures.delete(texture.id);
				this.report(
					diagnostics,
					"canvas2d-rendered-texture-unavailable",
					texture.id,
					`Canvas2D fallback omitted ${texture.id}: rendered texture has no 2D context`,
				);
				return null;
			}
			context.save();
			context.setTransform(1, 0, 0, 1, 0, 0);
			context.globalAlpha = 1;
			context.globalCompositeOperation = "source-over";
			context.filter = "none";
			context.clearRect(0, 0, texture.width, texture.height);
			texture.draw(context);
			context.restore();
			cached.contentHash = texture.contentHash;
		}
		return cached;
	}

	private acquireScratch(
		index: number,
		frame: Pick<FrameDescriptor, "width" | "height">,
	): CanvasSurface {
		if (
			this.scratchWidth !== frame.width ||
			this.scratchHeight !== frame.height
		) {
			this.releaseScratchSurfaces();
			this.scratchWidth = frame.width;
			this.scratchHeight = frame.height;
		}
		let surface = this.scratchSurfaces[index];
		if (!surface) {
			surface = createOffscreenCanvas({
				width: frame.width,
				height: frame.height,
			});
			this.scratchSurfaces[index] = surface;
		}
		return surface;
	}

	private releaseScratchSurfaces(): void {
		for (const surface of this.scratchSurfaces) releaseCanvas(surface);
		this.scratchSurfaces.length = 0;
		this.scratchWidth = 0;
		this.scratchHeight = 0;
	}

	private evictRenderedTextures(frame: FrameDescriptor): void {
		const referenced = collectFrameTextureIds(frame);
		for (const [id, cached] of this.renderedTextures) {
			if (referenced.has(id)) continue;
			releaseCanvas(cached.canvas);
			this.renderedTextures.delete(id);
		}
	}

	private report(
		diagnostics: Canvas2dDiagnostic[],
		code: string,
		detail: string,
		message: string,
	): void {
		const key = `${code}\u0000${detail}`;
		if (this.emittedDiagnostics.has(key)) return;
		this.emittedDiagnostics.add(key);
		diagnostics.push({ code, message });
	}
}

function canvasBlendMode(blendMode: BlendMode): GlobalCompositeOperation {
	if (blendMode === "normal") return "source-over";
	if (blendMode === "plus-lighter") return "lighter";
	return blendMode as GlobalCompositeOperation;
}

function drawLayer({
	context,
	source,
	transform,
	opacity,
	blendMode,
}: {
	context: Canvas2dRenderContext;
	source: CanvasImageSource;
	transform: QuadTransformDescriptor;
	opacity: number;
	blendMode: BlendMode;
}) {
	const x = transform.centerX - transform.width / 2;
	const y = transform.centerY - transform.height / 2;
	context.save();
	context.setTransform(1, 0, 0, 1, 0, 0);
	context.filter = "none";
	context.globalAlpha = clamp01(opacity);
	context.globalCompositeOperation = canvasBlendMode(blendMode);
	context.translate(transform.centerX, transform.centerY);
	context.rotate((transform.rotationDegrees * Math.PI) / 180);
	context.scale(transform.flipX ? -1 : 1, transform.flipY ? -1 : 1);
	context.translate(-transform.centerX, -transform.centerY);
	context.drawImage(source, x, y, transform.width, transform.height);
	context.restore();
}

function drawSurface({
	context,
	surface,
	frame,
	opacity,
	blendMode,
}: {
	context: Canvas2dRenderContext;
	surface: CanvasSurface;
	frame: Pick<FrameDescriptor, "width" | "height">;
	opacity: number;
	blendMode: BlendMode;
}) {
	context.save();
	context.setTransform(1, 0, 0, 1, 0, 0);
	context.filter = "none";
	context.globalAlpha = clamp01(opacity);
	context.globalCompositeOperation = canvasBlendMode(blendMode);
	context.drawImage(surface, 0, 0, frame.width, frame.height);
	context.restore();
}

function clearSurface(
	context: Canvas2dRenderContext,
	frame: Pick<FrameDescriptor, "width" | "height">,
) {
	context.save();
	context.setTransform(1, 0, 0, 1, 0, 0);
	context.globalAlpha = 1;
	context.globalCompositeOperation = "source-over";
	context.filter = "none";
	context.clearRect(0, 0, frame.width, frame.height);
	context.restore();
}

function get2dContext(surface: CanvasSurface): Canvas2dRenderContext | null {
	return surface.getContext("2d") as Canvas2dRenderContext | null;
}

function releaseCanvas(canvas: CanvasSurface): void {
	try {
		canvas.width = 0;
		canvas.height = 0;
	} catch {
		// Detached/closed surfaces may reject resizing; dropping the reference
		// is still enough for the browser to reclaim them.
	}
}

function hasEffectPasses(groups: readonly (readonly unknown[])[]): boolean {
	for (const group of groups) {
		if (group.length > 0) return true;
	}
	return false;
}

function collectFrameTextureIds(frame: FrameDescriptor): Set<string> {
	const ids = new Set<string>();
	const addLayer = (layer: LayerDescriptor) => {
		ids.add(layer.textureId);
		for (const mask of layer.masks ?? []) ids.add(mask.textureId);
	};
	for (const item of frame.items) {
		if (item.type === "layer") {
			addLayer(item);
		} else if (item.type === "transition") {
			addLayer(item.layerA);
			addLayer(item.layerB);
		}
	}
	return ids;
}

function toCssColor([red, green, blue, alpha]: [
	number,
	number,
	number,
	number,
]): string {
	return `rgba(${Math.round(clamp01(red) * 255)}, ${Math.round(clamp01(green) * 255)}, ${Math.round(clamp01(blue) * 255)}, ${clamp01(alpha)})`;
}

function clamp01(value: number): number {
	return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}
