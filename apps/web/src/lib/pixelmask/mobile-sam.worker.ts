import {
	configureWebOnnxWasm,
	createWebOnnxCpuExecutor,
} from "@rimecut/provider-rimeflow-webonnx-base";
import type { NnCpuTensor, NnInferenceSession } from "@rimecut/api";
import {
	MOBILE_SAM_PROFILE,
	mobileSamRgbTensor,
	mobileSamPromptTensors,
	decodeMobileSamMask,
} from "@rimecut/rimeflow-mobile-sam";
import type { PixelMaskPrompt } from "./generator";
import { downsamplePreviewFrame, mapPreviewMaskToElement } from "./coordinates";
import type { ElementBounds } from "@/lib/preview/element-bounds";

type GenerateMessage = {
	readonly type: "generate";
	readonly id: number;
	readonly image: {
		readonly width: number;
		readonly height: number;
		readonly data: ArrayBuffer;
	};
	readonly prompt: PixelMaskPrompt;
	readonly threshold: number;
	readonly cacheKey: string;
	readonly elementBounds?: ElementBounds;
	readonly canvasSize?: {
		readonly width: number;
		readonly height: number;
	};
};

type Message =
	| GenerateMessage
	| { readonly type: "cancel"; readonly id: number }
	| { readonly type: "warmup" }
	| { readonly type: "dispose" };

type Embedding = {
	readonly tensor: NnCpuTensor;
	readonly imageWidth: number;
	readonly imageHeight: number;
};

// This module runs exclusively in a dedicated Worker. Keep its scope local so
// adding the webworker lib does not change the editor's DOM/OPFS contracts.
const scope = self as unknown as {
	location: { origin: string };
	postMessage(message: unknown, transfer?: Transferable[]): void;
	addEventListener(
		type: "message",
		listener: (event: MessageEvent<Message>) => void,
	): void;
};
const executor = createWebOnnxCpuExecutor();
const cancelled = new Set<number>();
const embeddings = new Map<string, Embedding>();
let encoderSession: NnInferenceSession | null = null;
let decoderSession: NnInferenceSession | null = null;
let disposed = false;
// Warmup races the first generate; a single serial queue keeps both ordered.
let warmupPending: Promise<void> | null = null;
let serial = Promise.resolve();

function modelUrl(path: string): string {
	return new URL(path, scope.location.origin).href;
}

function ensureRunning(id: number): void {
	if (disposed || cancelled.has(id))
		throw new DOMException("Pixel mask generation was cancelled", "AbortError");
}

function resizeToProfile(image: ImageData): Float32Array {
	const canvas = new OffscreenCanvas(image.width, image.height);
	const context = canvas.getContext("2d", { willReadFrequently: true });
	if (!context)
		throw new Error("MobileSAM Worker could not create a CPU canvas");
	context.putImageData(image, 0, 0);
	const resize = MOBILE_SAM_PROFILE.input.browserExecutionResize;
	const resized = new OffscreenCanvas(resize.width, resize.height);
	const resizedContext = resized.getContext("2d", { willReadFrequently: true });
	if (!resizedContext)
		throw new Error("MobileSAM Worker could not resize the input image");
	resizedContext.drawImage(canvas, 0, 0, resize.width, resize.height);
	const rgba = resizedContext.getImageData(
		0,
		0,
		resize.width,
		resize.height,
	).data;
	return mobileSamRgbTensor(rgba);
}

async function sessions(): Promise<{
	encoder: NnInferenceSession;
	decoder: NnInferenceSession;
}> {
	if (!encoderSession) {
		encoderSession = await executor.createSession(
			modelUrl(MOBILE_SAM_PROFILE.encoder.asset),
			{
				executionProvider: "wasm",
				modelChecksum: MOBILE_SAM_PROFILE.encoder.sha256 || undefined,
			},
		);
	}
	if (!decoderSession) {
		decoderSession = await executor.createSession(
			modelUrl(MOBILE_SAM_PROFILE.decoder.asset),
			{
				executionProvider: "wasm",
				modelChecksum: MOBILE_SAM_PROFILE.decoder.sha256 || undefined,
			},
		);
	}
	return { encoder: encoderSession, decoder: decoderSession };
}

async function generate(message: GenerateMessage): Promise<void> {
	ensureRunning(message.id);
	// All pixel work stays in this worker: downsample the raw frame, run
	// inference, reproject to element-local space, and encode the retention
	// snapshot. The main thread only transfers the raw preview frame in and
	// receives finished artifacts out.
	const sourceCanvas = new OffscreenCanvas(
		message.image.width,
		message.image.height,
	);
	sourceCanvas
		.getContext("2d")
		?.putImageData(
			new ImageData(
				new Uint8ClampedArray(message.image.data),
				message.image.width,
				message.image.height,
			),
			0,
			0,
		);
	const image = downsamplePreviewFrame(sourceCanvas);
	const active = await sessions();
	let embedding = embeddings.get(message.cacheKey);
	if (!embedding) {
		const resize = MOBILE_SAM_PROFILE.input.browserExecutionResize;
		const input = resizeToProfile(image);
		const outputs = await executor.run(
			active.encoder,
			{
				[MOBILE_SAM_PROFILE.input.name]: {
					data: input,
					dims: [resize.height, resize.width, 3],
					type: "float32",
				},
			},
			[MOBILE_SAM_PROFILE.encoder.output],
		);
		const tensor = outputs[MOBILE_SAM_PROFILE.encoder.output];
		if (!tensor || !(tensor.data instanceof Float32Array))
			throw new Error(
				"MobileSAM encoder metadata mismatch: image_embeddings float32 output is required",
			);
		embedding = {
			tensor,
			imageWidth: image.width,
			imageHeight: image.height,
		};
		embeddings.clear();
		embeddings.set(message.cacheKey, embedding);
	}
	ensureRunning(message.id);
	const resize = MOBILE_SAM_PROFILE.input.browserExecutionResize;
	const prompt = mobileSamPromptTensors(
		message.prompt,
		resize.width,
		resize.height,
	);
	const outputs = await executor.run(
		active.decoder,
		{
			image_embeddings: embedding.tensor,
			point_coords: {
				data: prompt.pointCoords,
				dims: [1, 2, 2],
				type: "float32",
			},
			point_labels: { data: prompt.pointLabels, dims: [1, 2], type: "float32" },
			mask_input: {
				data: new Float32Array(256 * 256),
				dims: [1, 1, 256, 256],
				type: "float32",
			},
			has_mask_input: {
				data: new Float32Array([0]),
				dims: [1],
				type: "float32",
			},
			orig_im_size: {
				data: new Float32Array([
					MOBILE_SAM_PROFILE.input.browserExecutionResize.height,
					MOBILE_SAM_PROFILE.input.browserExecutionResize.width,
				]),
				dims: [2],
				type: "float32",
			},
		},
		[
			MOBILE_SAM_PROFILE.decoder.outputs.masks,
			MOBILE_SAM_PROFILE.decoder.outputs.iouPredictions,
		],
	);
	ensureRunning(message.id);
	const logits = outputs[MOBILE_SAM_PROFILE.decoder.outputs.masks];
	const iouPredictions =
		outputs[MOBILE_SAM_PROFILE.decoder.outputs.iouPredictions];
	if (
		!logits ||
		!iouPredictions ||
		!(logits.data instanceof Float32Array) ||
		!(iouPredictions.data instanceof Float32Array)
	)
		throw new Error(
			"MobileSAM decoder must return float32 masks and iou_predictions",
		);
	const previewMask = decodeMobileSamMask(
		{ data: logits.data, dims: logits.dims },
		{ data: iouPredictions.data, dims: iouPredictions.dims },
		image.width,
		image.height,
		message.threshold,
	);
	ensureRunning(message.id);
	const local =
		message.elementBounds && message.canvasSize
			? mapPreviewMaskToElement(
					{ width: image.width, height: image.height, data: previewMask },
					message.elementBounds,
					message.canvasSize,
				)
			: { width: image.width, height: image.height, data: previewMask };
	const snapshotCanvas = new OffscreenCanvas(image.width, image.height);
	snapshotCanvas.getContext("2d")?.putImageData(image, 0, 0);
	const snapshotBlob = await snapshotCanvas.convertToBlob({
		type: "image/png",
	});
	scope.postMessage(
		{
			type: "result",
			id: message.id,
			result: {
				width: local.width,
				height: local.height,
				data: local.data.buffer,
				snapshotBlob,
			},
		},
		[local.data.buffer],
	);
}

async function warmup(): Promise<void> {
	if (!disposed) await sessions();
}

async function dispose(): Promise<void> {
	disposed = true;
	embeddings.clear();
	if (encoderSession) await executor.releaseSession(encoderSession);
	if (decoderSession) await executor.releaseSession(decoderSession);
	encoderSession = null;
	decoderSession = null;
}

scope.addEventListener("message", (event: MessageEvent<Message>) => {
	const message = event.data;
	if (message.type === "cancel") {
		cancelled.add(message.id);
		return;
	}
	if (message.type === "warmup") {
		warmupPending = (warmupPending ?? Promise.resolve())
			.then(warmup, warmup)
			.then(() => undefined);
		serial = serial.then(
			async () => {
				await warmupPending;
			},
			async () => {
				await warmupPending;
			},
		);
		return;
	}
	if (message.type === "dispose") {
		serial = serial.then(dispose, dispose);
		return;
	}
	serial = serial
		.then(
			() => generate(message),
			() => generate(message),
		)
		.catch((error: unknown) => {
			if (!cancelled.has(message.id))
				scope.postMessage({
					type: "error",
					id: message.id,
					message: error instanceof Error ? error.message : String(error),
				});
		})
		.finally(() => cancelled.delete(message.id));
});

configureWebOnnxWasm({
	wasmPaths: new URL("/ort/", scope.location.origin).href,
	numThreads: 1,
});
