import { PANORAMA_INTERMEDIATE_ERP_OUTPUT_TAP_ID } from "@rimecut/panorama-contract";
import type {
	FrameDescriptor,
	LayerDescriptor,
} from "@/services/renderer/compositor/types";

export function getScopeFrameCaptureId(frame: FrameDescriptor): string | null {
	const id = PANORAMA_INTERMEDIATE_ERP_OUTPUT_TAP_ID;
	const captureIn = (layer: LayerDescriptor): string | null => {
		if (layer.globe || layer.motion) return null;
		const pass = layer.preTransformPasses?.find(
			(p) => p.captureId === id && (!p.op || p.op === "render"),
		);
		if (!pass) return null;
		return pass.namespace && pass.namespace !== "default"
			? `${pass.namespace}/${id}`
			: id;
	};
	for (const item of frame.items) {
		if (item.type === "sceneEffect") continue;
		const capture =
			item.type === "layer"
				? captureIn(item)
				: (captureIn(item.layerA) ?? captureIn(item.layerB));
		if (capture) return capture;
	}
	return null;
}
