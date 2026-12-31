import { describe, expect, test } from "bun:test";
import {
	ANDROID_PREVIEW_TRANSPORT_LIMITS,
	DESKTOP_READBACK_PREVIEW_TRANSPORT_LIMITS,
	resolvePreviewRenderScale,
	resolveTargetRenderSize,
	resolveTextureUploadSize,
	scaleFrameDescriptor,
	UNBOUNDED_PREVIEW_TRANSPORT_LIMITS,
	WINDOWS_GPU_PREVIEW_TRANSPORT_LIMITS,
} from "../render-scaling-policy";
import type { FrameDescriptor, LayerDescriptor } from "../types";

function makeLayer(
	width: number,
	height: number,
	overrides: Partial<LayerDescriptor> = {},
): LayerDescriptor {
	return {
		type: "layer",
		textureId: "front",
		transform: {
			centerX: width / 2,
			centerY: height / 2,
			width,
			height,
			rotationDegrees: 0,
			flipX: false,
			flipY: false,
		},
		opacity: 1,
		blendMode: "normal",
		effectPassGroups: [],
		...overrides,
	};
}

function makeFrame(
	width: number,
	height: number,
	items: FrameDescriptor["items"] = [makeLayer(width, height)],
): FrameDescriptor {
	return {
		width,
		height,
		clear: { color: [0, 0, 0, 1] },
		items,
		time: 0,
	};
}

describe("render-scaling-policy", () => {
	test("unbounded transport preserves 1080p, 4K, and 8K frames and reference identity", () => {
		for (const [width, height] of [
			[1920, 1080],
			[3840, 2160],
			[7680, 3840],
		] as const) {
			const frame = makeFrame(width, height);
			expect(
				resolvePreviewRenderScale(
					width,
					height,
					UNBOUNDED_PREVIEW_TRANSPORT_LIMITS,
				),
			).toBe(1);
			expect(
				scaleFrameDescriptor(frame, UNBOUNDED_PREVIEW_TRANSPORT_LIMITS),
			).toBe(frame);
			expect(
				resolveTextureUploadSize(
					width,
					height,
					UNBOUNDED_PREVIEW_TRANSPORT_LIMITS,
				),
			).toEqual({ width, height, scale: 1 });
		}
	});

	test("Windows GPU preview keeps 1080p and 4K verbatim and caps >4K to even dimensions with exact per-axis transforms", () => {
		const uhd = makeFrame(3840, 2160);
		expect(
			scaleFrameDescriptor(uhd, WINDOWS_GPU_PREVIEW_TRANSPORT_LIMITS),
		).toBe(uhd);

		const eightK = makeFrame(7680, 3840);
		const scaledEightK = scaleFrameDescriptor(
			eightK,
			WINDOWS_GPU_PREVIEW_TRANSPORT_LIMITS,
		);
		expect(scaledEightK.width).toBe(4096);
		expect(scaledEightK.height).toBe(2048);

		const nonEven = makeFrame(6000, 4000, [
			makeLayer(6000, 4000),
			{
				type: "transition",
				layerA: makeLayer(6000, 4000, { textureId: "a" }),
				layerB: makeLayer(6000, 4000, { textureId: "b" }),
				shader: "crossfade",
				progress: 0.5,
				uniforms: {},
			},
		]);
		const scaledNonEven = scaleFrameDescriptor(
			nonEven,
			WINDOWS_GPU_PREVIEW_TRANSPORT_LIMITS,
		);
		expect(scaledNonEven.width).toBe(4096);
		expect(scaledNonEven.height).toBe(2730);
		expect(scaledNonEven.width % 2).toBe(0);
		expect(scaledNonEven.height % 2).toBe(0);

		const layer = scaledNonEven.items[0];
		const transition = scaledNonEven.items[1];
		if (layer?.type !== "layer" || transition?.type !== "transition") {
			throw new Error("expected layer and transition items");
		}
		expect(layer.transform.width).toBeCloseTo(4096, 6);
		expect(layer.transform.height).toBeCloseTo(2730, 6);
		expect(layer.transform.centerX).toBeCloseTo(2048, 6);
		expect(layer.transform.centerY).toBeCloseTo(1365, 6);
		expect(transition.layerA.transform.width).toBeCloseTo(4096, 6);
		expect(transition.layerB.transform.height).toBeCloseTo(2730, 6);
	});

	test("leaves nested globe source transform intact while scaling the outer globe quad", () => {
		const globeSource = makeLayer(3840, 1920, { textureId: "erp-source" });
		const outerGlobe = makeLayer(7680, 3840, {
			textureId: "globe-backdrop",
			globe: {
				source: globeSource,
				sourceKey: "erp-source",
				observerQuaternion: [1, 0, 0, 0],
				viewRotation: [1, 0, 0, 0, 1, 0, 0, 0, 1],
				fov: 90,
				distortion: 0,
				aspect: 1,
				zoom: 1,
			},
		});
		const scaled = scaleFrameDescriptor(
			makeFrame(7680, 3840, [outerGlobe]),
			WINDOWS_GPU_PREVIEW_TRANSPORT_LIMITS,
		);
		const item = scaled.items[0];
		if (item?.type !== "layer" || !item.globe) {
			throw new Error("expected globe layer");
		}
		expect(item.transform.width).toBeCloseTo(4096, 6);
		expect(item.transform.height).toBeCloseTo(2048, 6);
		expect(item.globe.source.transform).toEqual(globeSource.transform);
	});

	test("enforces readback (2048) and Android (512) preview limits and never rounds upload edges to zero", () => {
		expect(
			resolveTargetRenderSize(
				3840,
				2160,
				DESKTOP_READBACK_PREVIEW_TRANSPORT_LIMITS,
			),
		).toMatchObject({ width: 2048, height: 1152 });
		expect(
			resolveTargetRenderSize(1920, 1080, ANDROID_PREVIEW_TRANSPORT_LIMITS),
		).toMatchObject({ width: 512, height: 288 });
		expect(
			resolveTextureUploadSize(8000, 1, ANDROID_PREVIEW_TRANSPORT_LIMITS),
		).toMatchObject({ width: 512, height: 1 });
	});
});
