import { featureRegistry } from "@/lib/plugins/registry";
import { MOBILE_SAM_PROFILE } from "@rimecut/rimeflow-mobile-sam";
import type { PixelMaskProfile } from "@rimecut/rimeflow-mobile-sam";
import type { ElementBounds } from "@/lib/preview/element-bounds";

export type PixelMaskPrompt =
	| {
			readonly kind: "box";
			readonly box: readonly [number, number, number, number];
	  }
	| {
			readonly kind: "points";
			readonly points: readonly {
				readonly x: number;
				readonly y: number;
				readonly label: 0 | 1;
			}[];
	  };

export interface PixelMaskResult {
	readonly width: number;
	readonly height: number;
	/** Row-major 8-bit coverage, exactly width * height bytes. */
	readonly data: Uint8Array;
	/** Worker-encoded PNG snapshot of the exact inference input (optional). */
	readonly snapshotBlob?: Blob;
}

export interface GeneratePixelMaskOptions {
	readonly signal?: AbortSignal;
	/** Decoder-logit threshold; default 0.0. */
	readonly threshold?: number;
	/** Reuses the Worker encoder embedding for repeated prompts on one snapshot. */
	readonly cacheKey?: string;
	/** Element geometry for worker-side element-local reprojection. */
	readonly elementBounds?: ElementBounds;
	/** Original preview canvas size the normalized prompt refers to. */
	readonly canvasSize?: { readonly width: number; readonly height: number };
}

type IdleDisposeTimer = ReturnType<typeof setTimeout>;

type WorkerControlMessage =
	| { readonly type: "warmup" }
	| { readonly type: "dispose" };

type WorkerRequest = {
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

type WorkerResponse =
	| {
			readonly type: "result";
			readonly id: number;
			readonly result: {
				readonly width: number;
				readonly height: number;
				readonly data: ArrayBuffer;
				/** Worker-encoded PNG of the exact inference input (optional). */
				readonly snapshotBlob?: Blob;
			};
	  }
	| { readonly type: "error"; readonly id: number; readonly message: string };

type Pending = {
	readonly resolve: (result: PixelMaskResult) => void;
	readonly reject: (error: Error) => void;
	readonly signal?: AbortSignal;
	readonly abort: () => void;
};

let worker: Worker | null = null;
let sequence = 0;
let imageSequence = 0;
const pending = new Map<number, Pending>();
const imageKeys = new WeakMap<ImageData, string>();

const WORKER_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
let idleTimer: IdleDisposeTimer | null = null;

function cancelIdleTimer(): void {
	if (idleTimer !== null) {
		clearTimeout(idleTimer);
		idleTimer = null;
	}
}

function scheduleIdleDispose(): void {
	cancelIdleTimer();
	// Keep the warm Worker (and its ORT sessions) across element switches; only
	// release after sustained inactivity so repeated AI cutouts stay instant.
	idleTimer = setTimeout(() => {
		idleTimer = null;
		disposePixelMaskGenerator();
	}, WORKER_IDLE_TIMEOUT_MS);
}

function abortError(): DOMException {
	return new DOMException("Pixel mask generation was cancelled", "AbortError");
}

function workerInstance(): Worker {
	if (worker) return worker;
	worker = new Worker(new URL("./mobile-sam.worker.ts", import.meta.url), {
		type: "module",
	});
	worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
		const message = event.data;
		const request = pending.get(message.id);
		if (!request) return;
		pending.delete(message.id);
		request.signal?.removeEventListener("abort", request.abort);
		if (message.type === "error") {
			request.reject(new Error(message.message));
			return;
		}
		request.resolve({
			width: message.result.width,
			height: message.result.height,
			data: new Uint8Array(message.result.data),
			snapshotBlob: message.result.snapshotBlob,
		});
	};
	worker.onerror = (event) => {
		const error = new Error(event.message || "MobileSAM Worker crashed");
		for (const request of pending.values()) {
			request.signal?.removeEventListener("abort", request.abort);
			request.reject(error);
		}
		pending.clear();
		worker?.terminate();
		worker = null;
	};
	return worker;
}

/** Start model load + WASM session creation in the background. */
export function warmupPixelMaskGenerator(): void {
	try {
		workerInstance().postMessage({
			type: "warmup",
		} satisfies WorkerControlMessage);
		scheduleIdleDispose();
	} catch {
		// Best-effort: the next real generation retries loading anyway.
	}
}

function validatePrompt(prompt: PixelMaskPrompt): void {
	const coordinate = (value: number) =>
		Number.isFinite(value) && value >= 0 && value <= 1;
	if (prompt.kind === "box") {
		if (
			!prompt.box.every(coordinate) ||
			prompt.box[0] >= prompt.box[2] ||
			prompt.box[1] >= prompt.box[3]
		) {
			throw new Error(
				"Pixel mask box must be ordered normalized [left, top, right, bottom]",
			);
		}
		return;
	}
	if (
		prompt.points.length !== 1 ||
		!prompt.points.every((point) => coordinate(point.x) && coordinate(point.y))
	) {
		throw new Error(
			"MobileSAM v1 requires exactly one normalized foreground or background point",
		);
	}
}

/** Profile recorded with generated matte metadata; no UI needs model-space math. */
export function getPixelMaskProfile(): PixelMaskProfile {
	return MOBILE_SAM_PROFILE;
}

export async function generatePixelMask(
	imageData: ImageData,
	prompt: PixelMaskPrompt,
	options: GeneratePixelMaskOptions = {},
): Promise<PixelMaskResult> {
	const runtime = featureRegistry
		.getCapabilityLookup()
		.get("runtime.nn.inference/v2");
	if (
		!runtime ||
		runtime.executionProvider !== "wasm" ||
		runtime.runtime !== "onnxruntime-web"
	)
		throw new Error(
			"A compatible WebONNX WASM inference provider is not available",
		);
	if (
		typeof options.threshold === "number" &&
		!Number.isFinite(options.threshold)
	)
		throw new Error("Pixel mask logits threshold must be finite");
	if (imageData.width < 1 || imageData.height < 1)
		return Promise.reject(
			new Error("Pixel mask image must have a non-zero size"),
		);
	if (options.signal?.aborted) return Promise.reject(abortError());
	try {
		validatePrompt(prompt);
	} catch (error) {
		return Promise.reject(error);
	}
	const id = ++sequence;
	const cacheKey =
		options.cacheKey ?? imageKeys.get(imageData) ?? `image-${++imageSequence}`;
	imageKeys.set(imageData, cacheKey);
	const pixels = new Uint8ClampedArray(imageData.data);
	return new Promise<PixelMaskResult>((resolve, reject) => {
		const abort = () => {
			if (!pending.delete(id)) return;
			options.signal?.removeEventListener("abort", abort);
			try {
				worker?.postMessage({ type: "cancel", id });
			} catch {
				// The request is already rejected; a failed best-effort cancel is harmless.
			}
			reject(abortError());
		};
		pending.set(id, { resolve, reject, signal: options.signal, abort });
		options.signal?.addEventListener("abort", abort, { once: true });
		const request: WorkerRequest = {
			type: "generate",
			id,
			image: {
				width: imageData.width,
				height: imageData.height,
				data: pixels.buffer,
			},
			prompt,
			threshold: options.threshold ?? 0,
			cacheKey,
			elementBounds: options.elementBounds,
			canvasSize: options.canvasSize,
		};
		try {
			workerInstance().postMessage(request, [pixels.buffer]);
		} catch (error) {
			pending.delete(id);
			options.signal?.removeEventListener("abort", abort);
			reject(error instanceof Error ? error : new Error(String(error)));
		}
	});
}

export function disposePixelMaskGenerator(): void {
	for (const [id, request] of pending) {
		pending.delete(id);
		request.signal?.removeEventListener("abort", request.abort);
		request.reject(abortError());
	}
	cancelIdleTimer();
	worker?.terminate();
	worker = null;
}
