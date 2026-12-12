export const MOBILE_SAM_PROFILE = {
	id: "akbartus-1024x684-f32",
	generatorId: "mobile-sam",
	generatorVersion: "1",
	input: {
		layout: "HWC",
		color: "RGB",
		range: "0..255",
		name: "input_image",
		shape: ["image_height", "image_width", 3] as const,
		// Current browser execution size, not an ONNX shape requirement.
		browserExecutionResize: { width: 1024, height: 684 },
	},
	encoder: {
		asset: "/models/mobile-sam-encoder-akbartus-1024x684-f32.onnx",
		output: "image_embeddings",
		sha256: "4125037c5e24d6ea58e201b20e8d8fbbbd1135c0b881e34a8074b8c4f07e6918",
	},
	decoder: {
		asset: "/models/mobile-sam-decoder-akbartus-1024x684-f32.onnx",
		sha256: "b0735abf07c7affddf20fffc3ce750f44af387ee6a7323880e909389ed15d279",
		inputs: [
			"image_embeddings",
			"point_coords",
			"point_labels",
			"mask_input",
			"has_mask_input",
			"orig_im_size",
		] as const,
		outputs: {
			masks: "masks",
			iouPredictions: "iou_predictions",
		},
	},
	prompt: {
		boxLabels: [2, 3] as const,
		pointLabels: [1, -1] as const,
	},
	output: { format: "r8", coordinateSpace: "input-image" },
	ort: { executionProvider: "wasm", version: "1.27" },
} as const;

export type PixelMaskProfile = typeof MOBILE_SAM_PROFILE;
