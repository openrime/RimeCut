import { describe, expect, test } from "bun:test";
import {
	buildFrameVisualKeyFrame,
	frameHasShaderPasses,
	frameRequiresUniqueSubmission,
	frameUsesShaderTime,
	hasMissingFrameTextures,
	programSubmissionBelongsToNamespace,
	programSubmissionRequiresImmediateExecution,
	rewriteFrameTextureIds,
	rewriteProgramSubmissionTextureIds,
} from "../frame-inspection";
import {
	PluginShaderRegistry,
	wgslReadsFrameTime,
} from "../plugin-shader-registry";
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

	test("classifies WGSL time invariance and omits monotonic frameIndex and invariant time from visual key", () => {
		expect(
			wgslReadsFrameTime(
				"// u.time in line comment\n/* u.time in block comment */\n@fragment fn main() -> @location(0) vec4<f32> { let timeline = 1.0; return vec4<f32>(timeline); }",
			),
		).toBe(false);
		expect(
			wgslReadsFrameTime(
				"struct U { time: f32 }; @group(1) @binding(0) var<uniform> u: U; @fragment fn main() -> @location(0) vec4<f32> { return vec4<f32>(u.time); }",
			),
		).toBe(true);

		const registry = new PluginShaderRegistry();
		registry.collectPendingEagerShaders([
			[
				{
					id: "plugin:pano-projector",
					wgslSource:
						"@fragment fn main() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }",
				},
				{
					id: "plugin:animated-noise",
					wgslSource:
						"@fragment fn main() -> @location(0) vec4<f32> { return vec4<f32>(params.time); }",
				},
			],
		]);
		expect(registry.isTimeInvariant("plugin:pano-projector")).toBe(true);
		expect(registry.isTimeInvariant("plugin:animated-noise")).toBe(false);
		expect(registry.isTimeInvariant("film_grain")).toBe(false);

		const invariantFrame: FrameDescriptor = {
			...makeFrame([
				makeLayer("front", {
					preTransformPasses: [
						{ shader: "plugin:pano-projector", uniforms: {} },
					],
				}),
			]),
			frameIndex: 42,
			time: 1.25,
		};
		expect(
			frameUsesShaderTime(invariantFrame, (id) => registry.isTimeInvariant(id)),
		).toBe(false);
		const keyA = buildFrameVisualKeyFrame(invariantFrame, (id) =>
			registry.isTimeInvariant(id),
		);
		const keyB = buildFrameVisualKeyFrame(
			{ ...invariantFrame, frameIndex: 43, time: 1.258333 },
			(id) => registry.isTimeInvariant(id),
		);
		expect(keyA).toEqual(keyB);
		expect("frameIndex" in keyA).toBe(false);
		expect("time" in keyA).toBe(false);

		const grainFrame: FrameDescriptor = {
			...makeFrame([
				makeLayer("front", {
					effectPassGroups: [[{ shader: "film_grain", uniforms: {} }]],
				}),
			]),
			frameIndex: 42,
			time: 1.25,
		};
		expect(
			frameUsesShaderTime(grainFrame, (id) => registry.isTimeInvariant(id)),
		).toBe(true);
		expect(
			buildFrameVisualKeyFrame(grainFrame, (id) => registry.isTimeInvariant(id))
				.time,
		).toBe(1.25);
	});

	test("classifies and rewrites ProgramPassSubmission records through shared backend-neutral helpers", () => {
		const deferred = {
			instanceKey: "occ",
			frameIndex: 1,
			sourceTextureId: "__scene:1:front",
			sourceWidth: 3840,
			sourceHeight: 3840,
			auxTextureId: "__scene:1:rear",
			passes: [
				{
					shader: "compute-a",
					namespace: "__scene:1:disflow/abc",
					auxTextureId: "__scene:1:rear",
				},
				{
					shader: "compute-b",
					namespace: "__scene:1:disflow/abc/sub",
					auxTextureId: "local-tap",
				},
			],
		};
		expect(programSubmissionRequiresImmediateExecution(deferred)).toBe(false);
		expect(
			programSubmissionBelongsToNamespace(deferred, "__scene:1:disflow/abc"),
		).toBe(true);
		expect(
			programSubmissionBelongsToNamespace(deferred, "__scene:2:disflow/abc"),
		).toBe(false);

		expect(
			programSubmissionRequiresImmediateExecution({
				...deferred,
				passes: [{ shader: "", op: "readback" }],
			}),
		).toBe(true);
		expect(
			programSubmissionRequiresImmediateExecution({
				...deferred,
				nativeGpuStep: {
					afterPasses: 1,
					pluginId: "p",
					operation: "op",
					namespace: "ns",
					buffers: [],
				},
			}),
		).toBe(true);

		const aliases = new Map<string, string>([
			["__scene:1:front", "video:occ:frame:0"],
			["__scene:1:rear", "video:occ:rear:frame:0"],
		]);
		const rewritten = rewriteProgramSubmissionTextureIds(
			deferred,
			(id) => aliases.get(id),
			{ width: 2048, height: 2048 },
		);
		expect(rewritten.sourceTextureId).toBe("video:occ:frame:0");
		expect(rewritten.auxTextureId).toBe("video:occ:rear:frame:0");
		expect(rewritten.sourceWidth).toBe(2048);
		expect(rewritten.sourceHeight).toBe(2048);
		expect(rewritten.passes[0]?.auxTextureId).toBe("video:occ:rear:frame:0");
		expect(rewritten.passes[1]?.auxTextureId).toBe("local-tap");
	});
});
