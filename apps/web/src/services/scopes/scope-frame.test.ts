import { expect, test } from "bun:test";
import { PANORAMA_INTERMEDIATE_ERP_OUTPUT_TAP_ID as id } from "@rimecut/panorama-contract";
import type {
	LayerDescriptor,
	FrameDescriptor,
} from "@/services/renderer/compositor/types";
import { getScopeFrameCaptureId } from "./scope-frame";

test("request exactly the ERP texture declared by this frame's render pass", () => {
	const layer: LayerDescriptor = {
		type: "layer",
		textureId: "video",
		opacity: 1,
		blendMode: "normal",
		effectPassGroups: [],
		masks: [],
		transform: {
			centerX: 8,
			centerY: 4,
			width: 16,
			height: 8,
			rotationDegrees: 0,
			flipX: false,
			flipY: false,
		},
	};
	const frame: FrameDescriptor = {
		width: 16,
		height: 8,
		clear: { color: [0, 0, 0, 1] },
		time: 0,
		items: [layer],
	};
	expect(getScopeFrameCaptureId(frame)).toBeNull();
	for (const namespace of [undefined, "default", "stitch/clip0"]) {
		const tap = { shader: "project", uniforms: {}, namespace, captureId: id };
		const captureLayer = { ...layer, preTransformPasses: [tap] };
		const key = namespace === "stitch/clip0" ? [namespace, id].join("/") : id;
		expect(getScopeFrameCaptureId({ ...frame, items: [captureLayer] })).toBe(
			key,
		);
		expect(
			getScopeFrameCaptureId({
				...frame,
				items: [
					{
						type: "transition",
						layerA: layer,
						layerB: captureLayer,
						shader: "blend",
						progress: 0.3,
						uniforms: {},
					},
				],
			}),
		).toBe(key);
		expect(
			getScopeFrameCaptureId({
				...frame,
				items: [{ ...layer, preTransformPasses: [{ ...tap, op: "compute" }] }],
			}),
		).toBeNull();
	}
});
