import { describe, expect, test } from "bun:test";
import {
	buildCompositorFrameKey,
	frameHasShaderPasses,
	frameRequiresUniqueSubmission,
	hasMissingFrameTextures,
	rewriteFrameTextureIds,
} from "../frame-inspection";
import type { FrameDescriptor, LayerDescriptor } from "../types";

function makeLayer(
	textureId: string,
	overrides: Partial<LayerDescriptor> = {},
): LayerDescriptor {
	return {
		type: "layer",
		textureId,
		transform: {
			centerX: 10,
			centerY: 10,
			width: 20,
			height: 20,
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

function makeFrame(items: FrameDescriptor["items"]): FrameDescriptor {
	return {
		width: 20,
		height: 20,
		clear: { color: [0, 0, 0, 1] },
		items,
		time: 0,
	};
}

describe("frame-inspection", () => {
	test("detects shader passes and unique submission passes across layers, transitions, scene effects, and globes", () => {
		expect(frameHasShaderPasses(makeFrame([makeLayer("front")]))).toBe(false);
		expect(frameRequiresUniqueSubmission(makeFrame([makeLayer("front")]))).toBe(
			false,
		);

		const sceneEffectFrame = makeFrame([
			{
				type: "sceneEffect",
				effectPassGroups: [
					[{ shader: "vignette", uniforms: {}, captureId: "tap-1" }],
				],
			},
		]);
		expect(frameHasShaderPasses(sceneEffectFrame)).toBe(true);
		expect(frameRequiresUniqueSubmission(sceneEffectFrame)).toBe(true);

		const globeFrame = makeFrame([
			makeLayer("backdrop", {
				globe: {
					source: makeLayer("erp", {
						preTransformPasses: [
							{
								shader: "pano",
								uniforms: {},
								readback: { id: "rb", source: { kind: "frame-source" } },
							},
						],
					}),
					sourceKey: "erp",
					observerQuaternion: [1, 0, 0, 0],
					viewRotation: [1, 0, 0, 0, 1, 0, 0, 0, 1],
					fov: 90,
					distortion: 0,
					aspect: 1,
					zoom: 1,
				},
			}),
		]);
		expect(frameHasShaderPasses(globeFrame)).toBe(true);
		expect(frameRequiresUniqueSubmission(globeFrame)).toBe(true);
	});

	test("checks missing textures across sources, masks, aux textures, and globes while exempting motion gauges", () => {
		const proceduralMotion = makeLayer("unused-motion-id", {
			motion: {
				orientation: [1, 0, 0, 0],
				sourceFrame: {
					referenceToNed: [1, 0, 0, 0],
					bodyFromFrd: [1, 0, 0, 0],
				},
				observerQuaternion: [1, 0, 0, 0],
				zoom: 1,
				showAxes: [true, true, true],
				axisColors: [
					[1, 0, 0, 1],
					[0, 1, 0, 1],
					[0, 0, 1, 1],
				],
				showLabels: true,
				centerShape: "sphere",
				size: 64,
			},
		});
		expect(
			hasMissingFrameTextures(makeFrame([proceduralMotion]), () => false),
		).toBe(false);

		const complexFrame = makeFrame([
			makeLayer("front", {
				masks: [{ textureId: "mask-1", feather: 0, inverted: false }],
				preTransformPasses: [
					{ shader: "pano", uniforms: {}, auxTextureId: "rear" },
				],
				effectPassGroups: [
					[{ shader: "lut", uniforms: {}, auxTextureId: "lut-aux" }],
				],
			}),
			{
				type: "sceneEffect",
				masks: [{ textureId: "scene-mask", feather: 0, inverted: false }],
				effectPassGroups: [],
			},
		]);
		const complete = new Set([
			"front",
			"mask-1",
			"rear",
			"lut-aux",
			"scene-mask",
		]);
		expect(
			hasMissingFrameTextures(complexFrame, (id) => complete.has(id)),
		).toBe(false);
		for (const requiredId of complete) {
			expect(
				hasMissingFrameTextures(
					complexFrame,
					(id) => complete.has(id) && id !== requiredId,
				),
			).toBe(true);
		}
	});

	test("rewrites layer, mask[], sceneEffect mask[], auxTextureId, transition, and globe source IDs while preserving identity on no-op", () => {
		const mapping = new Map<string, string>([
			["front", "native:front"],
			["rear", "native:rear"],
			["mask-a", "native:mask-a"],
			["scene-mask", "native:scene-mask"],
			["globe-src", "native:globe-src"],
		]);
		const untouched = makeFrame([makeLayer("static")]);
		expect(rewriteFrameTextureIds(untouched, (id) => mapping.get(id))).toBe(
			untouched,
		);

		const frame = makeFrame([
			makeLayer("front", {
				masks: [
					{ textureId: "mask-a", feather: 2, inverted: false },
					{ textureId: "static-mask", feather: 0, inverted: true },
				],
				preTransformPasses: [
					{ shader: "pano", uniforms: {}, auxTextureId: "rear" },
				],
				globe: {
					source: makeLayer("globe-src"),
					sourceKey: "globe-src",
					observerQuaternion: [1, 0, 0, 0],
					viewRotation: [1, 0, 0, 0, 1, 0, 0, 0, 1],
					fov: 90,
					distortion: 0,
					aspect: 1,
					zoom: 1,
				},
			}),
			{
				type: "sceneEffect",
				masks: [{ textureId: "scene-mask", feather: 1, inverted: false }],
				effectPassGroups: [
					[{ shader: "fx", uniforms: {}, auxTextureId: "rear" }],
				],
			},
		]);

		const rewritten = rewriteFrameTextureIds(frame, (id) => mapping.get(id));
		const layer = rewritten.items[0];
		const sceneEffect = rewritten.items[1];
		if (layer?.type !== "layer" || sceneEffect?.type !== "sceneEffect") {
			throw new Error("expected rewritten layer and sceneEffect");
		}
		expect(layer.textureId).toBe("native:front");
		expect(layer.masks?.map((mask) => mask.textureId)).toEqual([
			"native:mask-a",
			"static-mask",
		]);
		expect(layer.preTransformPasses?.[0]?.auxTextureId).toBe("native:rear");
		expect(layer.globe?.source.textureId).toBe("native:globe-src");
		expect(sceneEffect.masks?.[0]?.textureId).toBe("native:scene-mask");
		expect(sceneEffect.effectPassGroups[0]?.[0]?.auxTextureId).toBe(
			"native:rear",
		);
	});

	test("buildCompositorFrameKey omits monotonic frameIndex, gates time on shader passes, and rejects unique submissions", () => {
		const plainA: FrameDescriptor = {
			...makeFrame([makeLayer("front")]),
			time: 0.016,
			frameIndex: 10,
		};
		const plainB: FrameDescriptor = {
			...makeFrame([makeLayer("front")]),
			time: 0.033,
			frameIndex: 11,
		};
		expect(buildCompositorFrameKey(plainA)).toEqual(
			buildCompositorFrameKey(plainB),
		);
		expect(buildCompositorFrameKey(plainA)).not.toHaveProperty("frameIndex");
		expect(buildCompositorFrameKey(plainA)).not.toHaveProperty("time");

		const shaderSameTimeA: FrameDescriptor = {
			...makeFrame([
				makeLayer("front", {
					preTransformPasses: [{ shader: "pano-direct", uniforms: {} }],
				}),
			]),
			time: 0.5,
			frameIndex: 20,
		};
		const shaderSameTimeB: FrameDescriptor = {
			...shaderSameTimeA,
			frameIndex: 21,
		};
		const shaderLaterTime: FrameDescriptor = {
			...shaderSameTimeA,
			time: 0.516,
			frameIndex: 22,
		};
		expect(buildCompositorFrameKey(shaderSameTimeA)).toEqual(
			buildCompositorFrameKey(shaderSameTimeB),
		);
		expect(buildCompositorFrameKey(shaderSameTimeA)).not.toEqual(
			buildCompositorFrameKey(shaderLaterTime),
		);

		const uniqueFrame: FrameDescriptor = {
			...makeFrame([
				makeLayer("front", {
					preTransformPasses: [
						{
							shader: "pano-direct",
							uniforms: {},
							captureId: "scope-tap",
						},
					],
				}),
			]),
			time: 0.5,
			frameIndex: 23,
		};
		expect(buildCompositorFrameKey(uniqueFrame)).toBeNull();
	});
});
