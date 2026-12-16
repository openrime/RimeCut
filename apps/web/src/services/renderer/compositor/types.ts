import type { BlendMode } from "@/lib/rendering";
import type { EffectPass, EffectUniformValue } from "@/lib/effects/types";
import type { SourceOrientationFrame } from "@rimecut/api";
import type { TextAnimationConfig } from "@/lib/animation/text-animation";
import type { ResolvedTextBackground } from "@/lib/text/measure-element";

export type FrameDescriptor = {
	width: number;
	height: number;
	clear: {
		color: [number, number, number, number];
	};
	items: FrameItemDescriptor[];
	time: number;
	/**
	 * Host submission index that produced this frame. Readbacks encoded while
	 * rendering it carry this identity; omitted descriptors are not provider
	 * submissions and keep the host default (0).
	 */
	frameIndex?: number;
};

export type LayerDescriptor = {
	type: "layer";
	textureId: string;
	transform: QuadTransformDescriptor;
	opacity: number;
	blendMode: BlendMode;
	effectPassGroups: EffectPass[][];
	masks?: LayerMaskDescriptor[];
	preTransformPasses?: EffectPass[];
	/** Runtime observation only; ignored by the compositor shader descriptor. */
	sourceFrame?: {
		elementId: string;
		sourcePtsUs: number;
		elementLocalTime: number;
	};
	/** Attached only to globe gauge layers. Ignored by the shader descriptor. */
	gaugeElementId?: string;
	/** Optional globe descriptor for panorama globe gauge projection. */
	globe?: GlobeDescriptor;
	/** Procedural motion gauge; renders without any source texture. */
	motion?: MotionGaugeDescriptor;
};

/** Procedural motion gauge with an explicit producer-frame mapping. */
export type MotionGaugeDescriptor = {
	/** Raw producer quaternion; sourceFrame explicitly maps its two bases to FRD/NED. */
	orientation: [number, number, number, number];
	sourceFrame: SourceOrientationFrame;
	observerQuaternion: [number, number, number, number];
	zoom: number;
	showAxes: [boolean, boolean, boolean];
	axisColors: [
		[number, number, number, number],
		[number, number, number, number],
		[number, number, number, number],
	];
	showLabels: boolean;
	centerShape: "sphere" | "cube" | "helmet";
	outputDirection?: [number, number, number];
	size: number;
};

export type GlobeDescriptor = {
	source: LayerDescriptor;
	sourceKey: string;
	sourceTap?: string;
	sourceScope?: string;
	observerQuaternion: [number, number, number, number];
	viewRotation: [
		number,
		number,
		number,
		number,
		number,
		number,
		number,
		number,
		number,
	];
	fov: number;
	distortion: number;
	aspect: number;
	zoom: number;
	avm?: boolean;
	avmEyeZ?: number;
	inspector?: {
		distance: number;
		verticalFov: number;
		width: number;
		height: number;
		fullCoverage: boolean;
	};
};

export type FrameItemDescriptor =
	| LayerDescriptor
	| {
			type: "sceneEffect";
			effectPassGroups: EffectPass[][];
			masks?: LayerMaskDescriptor[];
	  }
	| {
			type: "transition";
			layerA: LayerDescriptor;
			layerB: LayerDescriptor;
			shader: string;
			progress: number;
			uniforms: Record<string, EffectUniformValue>;
	  };

export type QuadTransformDescriptor = {
	centerX: number;
	centerY: number;
	width: number;
	height: number;
	rotationDegrees: number;
	flipX: boolean;
	flipY: boolean;
};

export type LayerMaskDescriptor = {
	textureId: string;
	feather: number;
	inverted: boolean;
};

export type TextureCanvasDrawFn = (
	ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
) => void;

/**
 * A layer texture whose pixels come from somewhere outside the renderer —
 * typically a decoded video/image frame or a sticker. Cached by reference
 * identity of the source object.
 */
export type ExternalTextureDescriptor = {
	kind: "external";
	id: string;
	source: CanvasImageSource;
	width: number;
	height: number;
	contentHash?: string;
	/** Native/Tauri can load this path directly without RGBA IPC. */
	assetPath?: string;
};

/**
 * A layer texture that the renderer rasterizes from scene state (color fill,
 * text layout, mask shape, blur backdrop). Cached by `contentHash`: when it
 * matches the previous frame's hash for this id, the upload is skipped
 * entirely and the persistent canvas is not even cleared.
 */
export interface NativeGradientRecipe {
	readonly kind: "linear-gradient";
	readonly angleDegrees: number;
	readonly startColor: string;
	readonly endColor: string;
}

export interface NativeTextRecipe {
	readonly kind: "text";
	readonly content: string;
	readonly fontFamily: string;
	readonly fontSizePx: number;
	readonly fontWeight: string;
	readonly fontStyle: string;
	readonly textAlign: "left" | "center" | "right";
	readonly letterSpacing: number;
	readonly lineHeightPx: number;
	readonly color: string;
	readonly x: number;
	readonly y: number;
	readonly rotationDegrees: number;
	readonly scaleX: number;
	readonly scaleY: number;
	readonly background?: ResolvedTextBackground;
	readonly fontSizeRatio?: number;
	readonly textDecoration?: string;
	readonly textAnimation?: TextAnimationConfig;
	readonly localTime?: number;
	readonly elementDuration?: number;
}

/** One freeform anchor in normalized element-local mask coordinates. */
export interface NativeMaskPoint {
	readonly x: number;
	readonly y: number;
	readonly inX?: number;
	readonly inY?: number;
	readonly outX?: number;
	readonly outY?: number;
}

/** Text layout parameters for the built-in text mask raster. */
export interface NativeMaskTextRecipe {
	readonly content?: string;
	readonly fontSize?: number;
	readonly fontFamily?: string;
	readonly fontWeight?: string;
	readonly fontStyle?: string;
	readonly letterSpacing?: number;
	readonly lineHeight?: number;
	readonly textAlign?: string;
	readonly textDecoration?: string;
}

/**
 * Data-only public graphic recipe. `definitionId` selects a registry graphic
 * and `params` is the already-resolved parameter object; every shape, gradient
 * and stroke computation stays in the shared rasterizer. Unknown parameters
 * are preserved because the graphic registry is extensible.
 */
export interface NativeGraphicRecipe {
	readonly kind: "graphic";
	readonly definitionId: string;
	readonly params: Record<string, unknown>;
}

/** Data-only CSS background recipe evaluated by the shared rasterizer. */
export interface NativeCssBackgroundRecipe {
	readonly kind: "css-background";
	readonly css: string;
}

/**
 * Full data-only mask recipe shared with the native/WASM rasterizer.
 * `width`/`height` are the canvas dimensions; `maskWidth`/`maskHeight` are the
 * element-local mask size. Without `transform` the recipe rasterizes directly
 * in canvas coordinates. With `transform`, the element-local raster is scaled,
 * rotated, and placed through the element quad by the shared rasterizer.
 */
export interface NativeMaskRecipe {
	readonly kind: "mask-shape";
	/** Rasterizer shape id (`rectangle`, `ellipse`, `text`, `freeform`, ...). */
	readonly shape: string;
	readonly width: number;
	readonly height: number;
	readonly x?: number;
	readonly y?: number;
	readonly maskWidth?: number;
	readonly maskHeight?: number;
	readonly rotationDegrees?: number;
	readonly scale?: number;
	readonly transform?: QuadTransformDescriptor;
	readonly path?: readonly NativeMaskPoint[];
	readonly closed?: boolean;
	readonly text?: NativeMaskTextRecipe;
	readonly strokeWidth?: number;
	readonly strokeColor?: string;
	readonly strokeAlign?: string;
	readonly strokeOnly?: boolean;
	/**
	 * Provider matte texture id. A recipe that requires a matte cannot cross a
	 * data-only boundary because the matte pixels are host-owned resources.
	 */
	readonly matteTextureId?: string;
	readonly matteWidth?: number;
	readonly matteHeight?: number;
}

export type RenderedTextureDescriptor = {
	kind: "rendered";
	id: string;
	contentHash: string;
	renderContentHash?: string;
	renderPositionX?: number;
	renderPositionY?: number;
	width: number;
	height: number;
	draw: TextureCanvasDrawFn;
	/** Data-only recipe understood by native renderers; absent means Web-only rasterization. */
	recipe?:
		| { readonly kind: "solid-color"; readonly color: string }
		| NativeGradientRecipe
		| NativeTextRecipe
		| NativeMaskRecipe
		| NativeGraphicRecipe
		| NativeCssBackgroundRecipe;
};

/** A WebCodecs frame uploaded directly through copyExternalImageToTexture. */
export type VideoFrameTextureDescriptor = {
	kind: "video-frame";
	id: string;
	source: VideoFrame;
	width: number;
	height: number;
	/** Source policy for the browser's gamma 2.2 to sRGB upload. */
	readonly restoreSourceGamma22?: boolean;
	/** A private upload made from a clone of the decoder's original sample. */
	readonly preparedFor?: { readonly id: string; readonly source: VideoFrame };
};

export type Lut3dTextureDescriptor = {
	kind: "lut3d";
	id: string;
	data: Uint8Array;
	contentHash: string;
};

/** A texture decoded and owned by the native media plugin. */
export type NativeTextureDescriptor = {
	kind: "native-texture";
	id: string;
	textureId: string;
	/** Actual decoded PTS; slot identity alone is reused across pictures. */
	sourceTimestampSeconds?: number;
	width: number;
	height: number;
};

/** An explicit decode-pending image. Native keeps an existing texture mapping. */
export type PlaceholderTextureDescriptor = {
	kind: "placeholder";
	id: string;
	source: CanvasImageSource;
	width: number;
	height: number;
};

export type TextureUploadDescriptor =
	| ExternalTextureDescriptor
	| RenderedTextureDescriptor
	| VideoFrameTextureDescriptor
	| Lut3dTextureDescriptor
	| NativeTextureDescriptor
	| PlaceholderTextureDescriptor;
