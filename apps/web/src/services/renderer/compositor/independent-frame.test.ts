import { describe, expect, it } from "bun:test";
import type { FrameDescriptor, TextureUploadDescriptor } from "./types";
import { namespaceIndependentFrame } from "./independent-frame";

const texture = (id: string): TextureUploadDescriptor => ({
	kind: "rendered",
	id,
	contentHash: id,
	width: 1,
	height: 1,
	draw: () => {},
});

describe("namespaceIndependentFrame", () => {
	it("rewrites every uploaded texture reference without mutating the source frame", () => {
		const frame: FrameDescriptor = {
			width: 4,
			height: 2,
			clear: { color: [0, 0, 0, 1] },
			time: 0,
			items: [
				{
					type: "layer",
					textureId: "front",
					transform: {
						centerX: 0.5,
						centerY: 0.5,
						width: 1,
						height: 1,
						rotationDegrees: 0,
						flipX: false,
						flipY: false,
					},
					opacity: 1,
					blendMode: "normal",
					effectPassGroups: [
						[{ shader: "effect", uniforms: {}, auxTextureId: "rear" }],
					],
					preTransformPasses: [
						{ shader: "direct", uniforms: {}, auxTextureId: "rear" },
					],
					masks: [
						{ textureId: "mask", feather: 0, inverted: false },
						{ textureId: "mask", feather: 2, inverted: false },
					],
				},
				{
					type: "sceneEffect",
					effectPassGroups: [
						[{ shader: "scene", uniforms: {}, auxTextureId: "rear" }],
					],
					masks: [{ textureId: "mask", feather: 0, inverted: false }],
				},
				{
					type: "transition",
					layerA: {
						type: "layer",
						textureId: "a",
						transform: {
							centerX: 2,
							centerY: 1,
							width: 4,
							height: 2,
							rotationDegrees: 0,
							flipX: false,
							flipY: false,
						},
						opacity: 1,
						blendMode: "normal",
						effectPassGroups: [],
						masks: [],
					},
					layerB: {
						type: "layer",
						textureId: "b",
						transform: {
							centerX: 2,
							centerY: 1,
							width: 4,
							height: 2,
							rotationDegrees: 0,
							flipX: false,
							flipY: false,
						},
						opacity: 1,
						blendMode: "normal",
						effectPassGroups: [],
						masks: [],
					},
					shader: "transition",
					progress: 0.5,
					uniforms: {},
				},
			],
		};
		const result = namespaceIndependentFrame(
			frame,
			["front", "rear", "mask", "a", "b"].map(texture),
			"tmp:",
		);

		expect(result.textureIds).toEqual([
			"tmp:front",
			"tmp:rear",
			"tmp:mask",
			"tmp:a",
			"tmp:b",
		]);
		expect(result.frame.items).toMatchObject([
			{
				textureId: "tmp:front",
				effectPassGroups: [[{ auxTextureId: "tmp:rear" }]],
				preTransformPasses: [{ auxTextureId: "tmp:rear" }],
				masks: [{ textureId: "tmp:mask" }, { textureId: "tmp:mask" }],
			},
			{
				effectPassGroups: [[{ auxTextureId: "tmp:rear" }]],
				masks: [{ textureId: "tmp:mask" }],
			},
			{
				layerA: { textureId: "tmp:a" },
				layerB: { textureId: "tmp:b" },
			},
		]);
		expect(frame.items[0]).toMatchObject({
			textureId: "front",
			masks: [{ textureId: "mask" }, { textureId: "mask" }],
		});
	});

	it("keeps program pass resource references when a namespace is applied", () => {
		const frame: FrameDescriptor = {
			width: 4,
			height: 2,
			clear: { color: [0, 0, 0, 1] },
			time: 0,
			items: [
				{
					type: "layer",
					textureId: "front",
					transform: {
						centerX: 2,
						centerY: 1,
						width: 4,
						height: 2,
						rotationDegrees: 0,
						flipX: false,
						flipY: false,
					},
					opacity: 1,
					blendMode: "normal",
					effectPassGroups: [],
					masks: [],
					preTransformPasses: [
						{
							shader: "surf",
							uniforms: {},
							op: "readback",
							readback: {
								id: "corners",
								source: { kind: "tap", id: "tap-1" },
							},
						},
					],
				},
			],
		};

		const result = namespaceIndependentFrame(
			frame,
			["front", "rear"].map(texture),
			"tmp:",
		);

		const pass =
			result.frame.items[0]?.type === "layer"
				? result.frame.items[0].preTransformPasses?.[0]
				: undefined;
		expect(pass?.op).toBe("readback");
		expect(pass?.readback?.source).toEqual({ kind: "tap", id: "tap-1" });
	});

	it("leaves preTransformPasses absent rather than writing an undefined key", () => {
		// A present-but-undefined key deserializes as a unit value on the Rust
		// side, where `pre_transform_passes` is `#[serde(default)] Vec<_>` ?
		// `#[serde(default)]` covers an absent field but not an explicit
		// `#[serde(default)]` covers an absent field but not an explicit
		// undefined, so materializing the key breaks the whole frame with
		// "invalid type: unit value, expected a sequence".
		const frame: FrameDescriptor = {
			width: 4,
			height: 2,
			clear: { color: [0, 0, 0, 1] },
			time: 0,
			items: [
				{
					type: "layer",
					textureId: "front",
					transform: {
						centerX: 0.5,
						centerY: 0.5,
						width: 1,
						height: 1,
						rotationDegrees: 0,
						flipX: false,
						flipY: false,
					},
					opacity: 1,
					blendMode: "normal",
					effectPassGroups: [],
					masks: [],
				},
			],
		};

		const result = namespaceIndependentFrame(frame, [texture("front")], "tmp:");
		const item = result.frame.items[0];

		expect(item).toMatchObject({ textureId: "tmp:front" });
		expect("preTransformPasses" in item).toBe(false);
	});
});
