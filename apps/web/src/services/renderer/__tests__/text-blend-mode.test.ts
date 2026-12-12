import { expect, test } from "bun:test";
import { buildSceneFrame } from "@/services/renderer/scene-frame-adapter";
import { HostTextureRasterizer } from "@/services/renderer/scene-rasterizer";
import {
	sceneWithTracks,
	textElement,
	textTrack,
} from "@/test-utils/factories";

test("text multiply blending is preserved with a real shaped Rust text texture", async () => {
	const scene = sceneWithTracks({
		overlayTracks: [
			textTrack({
				elements: [
					textElement({
						id: "title",
						params: {
							content: "hello",
							blendMode: "multiply",
							fontFamily: "Arial",
						},
					}),
				],
			}),
		],
	});
	const rasterizer = new HostTextureRasterizer();
	try {
		const prepared = await buildSceneFrame(
			{
				payload: scene,
				time: 0,
				width: 192,
				height: 108,
				background: { type: "color", color: "#ffffff" },
			},
			{
				rasterizer,
				source: async () => {
					throw new Error("Text has no decoded source dependency");
				},
			},
		);
		const layer = prepared.frame.items.find((item) => item.type === "layer");
		expect(layer?.type).toBe("layer");
		if (layer?.type !== "layer") throw new Error("Missing text layer");
		expect(layer.blendMode).toBe("multiply");
		const texture = prepared.textures.find(
			(item) => item.id === layer.textureId,
		);
		expect(texture?.kind).toBe("rendered");
		if (texture?.kind !== "rendered")
			throw new Error("Missing shaped text texture");
		expect(texture.width).toBe(192);
		expect(texture.height).toBe(108);
	} finally {
		rasterizer.free();
	}
});
