import type { FrameDescriptor, QuadTransformDescriptor } from "./types";

/**
 * Physical presentation and upload limits declared by a compositor transport.
 *
 * Upstream preview and renderer layers always author scenes in the logical
 * project canvas coordinate space. Transports declare only their physical
 * capability limits here and execute this shared policy faithfully instead of
 * inventing backend-specific viewport or DOM downsampling semantics.
 */
export interface PreviewTransportLimits {
	/**
	 * Maximum pixel edge supported by the transport for preview frames and
	 * preview texture uploads. `null` keeps the logical dimensions verbatim.
	 */
	readonly maxDimension: number | null;
	/**
	 * Round scaled frame target dimensions to even multiples (for example NV12
	 * 4:2:0 video-processor targets on Windows WebView2 TextureStream).
	 */
	readonly requireEvenDimensions: boolean;
}

export const UNBOUNDED_PREVIEW_TRANSPORT_LIMITS: PreviewTransportLimits = {
	maxDimension: null,
	requireEvenDimensions: false,
};

export const WINDOWS_GPU_PREVIEW_TRANSPORT_LIMITS: PreviewTransportLimits = {
	maxDimension: 4096,
	requireEvenDimensions: true,
};

export const DESKTOP_READBACK_PREVIEW_TRANSPORT_LIMITS: PreviewTransportLimits =
	{
		maxDimension: 2048,
		requireEvenDimensions: false,
	};

export const ANDROID_PREVIEW_TRANSPORT_LIMITS: PreviewTransportLimits = {
	maxDimension: 512,
	requireEvenDimensions: false,
};

export interface TargetRenderSize {
	readonly width: number;
	readonly height: number;
	readonly scale: number;
	readonly scaleX: number;
	readonly scaleY: number;
}

export interface TextureUploadSize {
	readonly width: number;
	readonly height: number;
	readonly scale: number;
}

/**
 * Compute the uniform scale factor needed to fit `width x height` inside the
 * transport's maximum edge. Returns `1` when unbounded or already within cap.
 */
export function resolvePreviewRenderScale(
	width: number,
	height: number,
	limits: PreviewTransportLimits,
): number {
	const maxDimension = limits.maxDimension;
	if (maxDimension === null) return 1;
	const maxEdge = Math.max(width, height);
	if (maxEdge <= 0 || maxEdge <= maxDimension) return 1;
	return maxDimension / maxEdge;
}

/**
 * Resolve the physical output dimensions and exact per-axis transform scale
 * factors for a logical frame under `limits`.
 *
 * When `requireEvenDimensions` is set, rounded dimensions can differ by up to
 * 1px from the uniform scale ratio; returning per-axis `scaleX` / `scaleY`
 * keeps full-frame layers aligned to the rounded output target so compositor
 * direct fast-paths continue to match.
 */
export function resolveTargetRenderSize(
	width: number,
	height: number,
	limits: PreviewTransportLimits,
): TargetRenderSize {
	const scale = resolvePreviewRenderScale(width, height, limits);
	if (scale === 1) {
		return {
			width,
			height,
			scale: 1,
			scaleX: 1,
			scaleY: 1,
		};
	}
	const targetWidth = limits.requireEvenDimensions
		? Math.max(2, Math.round((width * scale) / 2) * 2)
		: Math.max(1, Math.round(width * scale));
	const targetHeight = limits.requireEvenDimensions
		? Math.max(2, Math.round((height * scale) / 2) * 2)
		: Math.max(1, Math.round(height * scale));
	return {
		width: targetWidth,
		height: targetHeight,
		scale,
		scaleX: width > 0 ? targetWidth / width : scale,
		scaleY: height > 0 ? targetHeight / height : scale,
	};
}

/**
 * Resolve bounded texture upload dimensions for a bitmap or rendered overlay
 * under `limits`. Unbounded limits preserve the authored dimensions verbatim.
 */
export function resolveTextureUploadSize(
	width: number,
	height: number,
	limits: PreviewTransportLimits,
): TextureUploadSize {
	const scale = resolvePreviewRenderScale(width, height, limits);
	if (scale === 1) return { width, height, scale: 1 };
	return {
		width: Math.max(1, Math.round(width * scale)),
		height: Math.max(1, Math.round(height * scale)),
		scale,
	};
}

export function scaleTransformDescriptor(
	transform: QuadTransformDescriptor,
	scaleX: number,
	scaleY = scaleX,
): QuadTransformDescriptor {
	return {
		...transform,
		centerX: transform.centerX * scaleX,
		centerY: transform.centerY * scaleY,
		width: transform.width * scaleX,
		height: transform.height * scaleY,
	};
}

/**
 * Adapt a logical `FrameDescriptor` to the transport's physical preview
 * limits. Returns the original reference unchanged when no scaling is needed.
 */
export function scaleFrameDescriptor(
	frame: FrameDescriptor,
	limits: PreviewTransportLimits,
): FrameDescriptor {
	const target = resolveTargetRenderSize(frame.width, frame.height, limits);
	if (target.scale === 1) return frame;
	return {
		...frame,
		width: target.width,
		height: target.height,
		items: frame.items.map((item) => {
			if (item.type === "layer") {
				return {
					...item,
					transform: scaleTransformDescriptor(
						item.transform,
						target.scaleX,
						target.scaleY,
					),
				};
			}
			if (item.type === "transition") {
				return {
					...item,
					layerA: {
						...item.layerA,
						transform: scaleTransformDescriptor(
							item.layerA.transform,
							target.scaleX,
							target.scaleY,
						),
					},
					layerB: {
						...item.layerB,
						transform: scaleTransformDescriptor(
							item.layerB.transform,
							target.scaleX,
							target.scaleY,
						),
					},
				};
			}
			return item;
		}),
	};
}
