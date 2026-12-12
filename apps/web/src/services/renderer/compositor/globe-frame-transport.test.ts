import { expect, test } from "bun:test";
import type {
	FrameDescriptor,
	LayerDescriptor,
	TextureUploadDescriptor,
} from "./types";
import { namespaceIndependentFrame } from "./independent-frame";
import { toPortablePreparedFrame } from "@/lib/headless/portable-frame";

function makeFrame(): FrameDescriptor {
	const source: LayerDescriptor = {
		type: "layer",
		textureId: "front",
		opacity: 1,
		blendMode: "normal",
		transform: {
			centerX: 256,
			centerY: 128,
			width: 512,
			height: 256,
			rotationDegrees: 0,
			flipX: false,
			flipY: false,
		},
		effectPassGroups: [],
		mask: null,
		preTransformPasses: [
			{ shader: "panorama", uniforms: {}, auxTextureId: "rear" },
		],
	};
	return {
		width: 512,
		height: 512,
		time: 2,
		clear: { color: [0, 0, 0, 0] },
		items: [
			{
				...source,
				globe: {
					source,
					sourceKey: "clip:2000000",
					observerQuaternion: [1, 0, 0, 0],
					viewRotation: [1, 0, 0, 0, 1, 0, 0, 0, 1],
					fov: 120,
					distortion: 0.5,
					aspect: 2,
					zoom: 1,
				},
			},
		],
	};
}

test("independent globe rendering namespaces both source video tracks", () => {
	const textures: TextureUploadDescriptor[] = ["front", "rear"].map((id) => ({
		kind: "native-texture",
		id,
		textureId: `native-${id}`,
		width: 16,
		height: 16,
	}));
	const input = makeFrame();
	const output = namespaceIndependentFrame(input, textures, "properties:");
	const layer = output.frame.items[0];
	expect(layer.type).toBe("layer");
	if (layer.type !== "layer") throw new Error("Missing layer");
	expect(layer.globe?.source.textureId).toBe("properties:front");
	expect(layer.globe?.source.preTransformPasses?.[0].auxTextureId).toBe(
		"properties:rear",
	);
	expect(layer.globe?.sourceKey).toBe("properties:clip:2000000");
	expect(input.items[0]).toMatchObject({
		globe: { source: { textureId: "front" } },
	});
});

test("portable native globe frames resolve source texture aliases without mutating input", () => {
	const textures: TextureUploadDescriptor[] = ["front", "rear"].map((id) => ({
		kind: "native-texture",
		id,
		textureId: `native-${id}`,
		width: 16,
		height: 16,
	}));
	const input = makeFrame();
	const output = toPortablePreparedFrame(input, textures);
	const layer = output.frame.items[0];
	if (layer.type !== "layer") throw new Error("Missing layer");
	expect(layer.globe?.source.textureId).toBe("native-front");
	expect(layer.globe?.source.preTransformPasses?.[0].auxTextureId).toBe(
		"native-rear",
	);
	expect(input.items[0]).toMatchObject({
		globe: { source: { textureId: "front" } },
	});
});
