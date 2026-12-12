import * as trackingWasm from "../../../plugin-tracking/wasm/pkg/rimeflow_tracking.js";
import type {
	InferenceFrame,
	InferenceWorkerDiagnostic,
	InferenceWorkerRequest,
	InferenceWorkerResponse,
} from "@rimecut/inference-contract";
import {
	INFERENCE_WORKER_PROTOCOL,
	isInferenceFrame,
	isInferenceWorkerRequest,
} from "@rimecut/inference-contract";
import type {
	TrackingDetection,
	TrackingDetectResult,
	TrackerSeed,
	TrackerUpdate,
} from "@rimecut/tracking-contract";
import * as ort from "onnxruntime-web/webgpu";

type WorkerScope = {
	readonly location?: {
		readonly href: string;
		readonly origin?: string;
	};
	postMessage(
		message: InferenceWorkerResponse,
		transfer?: Transferable[],
	): void;
	addEventListener(
		type: "message",
		listener: (event: MessageEvent<unknown>) => void,
	): void;
};

function resolveWorkerAssetUrl(scope: WorkerScope, assetUrl: string): string {
	const location = scope.location;
	if (!location?.href) return assetUrl;
	try {
		return new URL(assetUrl, location.href).href;
	} catch (error) {
		// Dedicated module Workers commonly run from a blob URL. Blob URLs cannot
		// be used as a base for root-relative HTTP assets; use the creator page's
		// origin instead, which is exposed by WorkerLocation.origin.
		if (location.href.startsWith("blob:") && location.origin) {
			return new URL(assetUrl, location.origin).href;
		}
		throw error;
	}
}

type YoloRuntime = {
	free(): void;
	release(): void;
	init_with_options(modelUrl: string, init: unknown): Promise<void>;
	detect_and_track_frame(frame: unknown): Promise<Float32Array>;
	detect_only_frame(frame: unknown): Promise<Float32Array>;
};

type YoloWasmModule = {
	default(input?: unknown): Promise<unknown>;
	YoloTrackerWasm: new () => YoloRuntime;
};

type YoloInit = {
	readonly canvasWidth: number;
	readonly canvasHeight: number;
	readonly modelAssetUrl: string;
	readonly wasmAssetUrl: string;
	readonly ortWasmPaths: string;
};

type Job =
	| { readonly op: "detect"; readonly frame: InferenceFrame }
	| { readonly op: "step"; readonly frame: InferenceFrame }
	| { readonly op: "seed"; readonly seed: TrackerSeed }
	| { readonly op: "remove"; readonly targetId: string };

type RawTrack = {
	trackId: number;
	bbox: [number, number, number, number];
	score: number;
	classId: number;
};
type Target = { x: number; y: number; trackId?: number };

const PROVIDER_ID = "org.rimecut.tracking-yolov8n";
const DETECT = "compute.tracking.detect/v1";
const TRACK = "compute.tracking.track/v1";
const COCO = [
	"person",
	"bicycle",
	"car",
	"motorcycle",
	"airplane",
	"bus",
	"train",
	"truck",
	"boat",
	"traffic light",
	"fire hydrant",
	"stop sign",
	"parking meter",
	"bench",
	"bird",
	"cat",
	"dog",
	"horse",
	"sheep",
	"cow",
	"elephant",
	"bear",
	"zebra",
	"giraffe",
	"backpack",
	"umbrella",
	"handbag",
	"tie",
	"suitcase",
	"frisbee",
	"skis",
	"snowboard",
	"sports ball",
	"kite",
	"baseball bat",
	"baseball glove",
	"skateboard",
	"surfboard",
	"tennis racket",
	"bottle",
	"wine glass",
	"cup",
	"fork",
	"knife",
	"spoon",
	"bowl",
	"banana",
	"apple",
	"sandwich",
	"orange",
	"broccoli",
	"carrot",
	"hot dog",
	"pizza",
	"donut",
	"cake",
	"chair",
	"couch",
	"potted plant",
	"bed",
	"dining table",
	"toilet",
	"tv",
	"laptop",
	"mouse",
	"remote",
	"keyboard",
	"cell phone",
	"microwave",
	"oven",
	"toaster",
	"sink",
	"refrigerator",
	"book",
	"clock",
	"vase",
	"scissors",
	"teddy bear",
	"hair drier",
	"toothbrush",
];

function diagnostic(
	message: string,
	code: InferenceWorkerDiagnostic["code"],
): InferenceWorkerDiagnostic {
	return {
		code,
		stage: code === "runtime-initialization-failed" ? "runtime" : "job",
		message,
		recoverable: false,
		providerId: PROVIDER_ID,
	};
}

function parse(raw: Float32Array, tracked: boolean): RawTrack[] {
	const width = tracked ? 7 : 6;
	const result: RawTrack[] = [];
	for (let i = 0; i + width <= raw.length; i += width) {
		const offset = tracked ? 1 : 0;
		result.push({
			trackId: tracked ? raw[i] : -1,
			bbox: [
				raw[i + offset],
				raw[i + offset + 1],
				raw[i + offset + 2],
				raw[i + offset + 3],
			],
			score: raw[i + offset + 4],
			classId: raw[i + offset + 5],
		});
	}
	return result;
}

async function canvasFor(
	frame: InferenceFrame,
): Promise<{ canvas: OffscreenCanvas | ImageBitmap; close?: () => void }> {
	if (frame.kind === "image-bitmap") {
		return {
			canvas: frame.source,
			close: frame.source.close.bind(frame.source),
		};
	}
	if (frame.kind === "video-frame") {
		if (typeof createImageBitmap !== "function") {
			frame.source.close();
			throw new Error(
				"createImageBitmap is unavailable in the inference Worker",
			);
		}
		try {
			const bitmap = await createImageBitmap(frame.source, {
				resizeWidth: frame.width,
				resizeHeight: frame.height,
				resizeQuality: "high",
			});
			return { canvas: bitmap, close: bitmap.close.bind(bitmap) };
		} finally {
			frame.source.close();
		}
	}
	if (typeof OffscreenCanvas === "undefined") {
		throw new Error("OffscreenCanvas is unavailable");
	}
	const canvas = new OffscreenCanvas(frame.width, frame.height);
	const context = canvas.getContext("2d");
	if (!context) throw new Error("Unable to create worker canvas");
	if (frame.pixels.byteLength !== frame.width * frame.height * 4) {
		throw new Error("Malformed rgba8 frame payload");
	}
	context.putImageData(
		new ImageData(
			new Uint8ClampedArray(frame.pixels),
			frame.width,
			frame.height,
		),
		0,
		0,
	);
	return { canvas };
}

export function installYoloTrackingWorker(
	scope: WorkerScope = globalThis as unknown as WorkerScope,
	wasmModule: YoloWasmModule = trackingWasm as unknown as YoloWasmModule,
): void {
	// wasm-bindgen forbids re-entrant borrows of the same Rust object: while a
	// step job is suspended awaiting ORT inference (an async &mut self call), a
	// concurrent dispose (release/free) would crash the worker with
	// "recursive use of an object detected". Serialize every message handler.
	let sessionId = "";
	let capability = "";
	let runtime: YoloRuntime | null = null;
	const targets = new Map<string, Target>();
	let queueTail: Promise<void> = Promise.resolve();
	const serialize = (task: () => Promise<void>): void => {
		queueTail = queueTail.then(task, task);
	};
	const send = (message: InferenceWorkerResponse, transfer?: Transferable[]) =>
		scope.postMessage(message, transfer);
	const fail = (
		requestId: string | undefined,
		error: unknown,
		code: InferenceWorkerDiagnostic["code"] = "job-failed",
	) =>
		send({
			type: "error",
			protocol: INFERENCE_WORKER_PROTOCOL,
			sessionId,
			...(requestId === undefined ? {} : { requestId }),
			diagnostic: diagnostic(
				error instanceof Error ? error.message : String(error),
				code,
			),
		});

	const handle = async (
		request: InferenceWorkerRequest<YoloInit, Job>,
	): Promise<void> => {
		if (request.type === "init") {
			const descriptor = request.descriptor;
			if (!descriptor) {
				fail(undefined, "Missing worker descriptor", "invalid-descriptor");
				return;
			}
			sessionId = request.sessionId;
			capability = descriptor.capability;
			try {
				if (capability !== DETECT && capability !== TRACK) {
					throw new Error(`Unsupported tracking capability: ${capability}`);
				}
				const init = descriptor.init;
				if (
					typeof wasmModule.default !== "function" ||
					typeof wasmModule.YoloTrackerWasm !== "function"
				) {
					throw new Error(
						"Tracking WASM module is missing generated runtime exports",
					);
				}
				await wasmModule.default({
					module_or_path: resolveWorkerAssetUrl(scope, init.wasmAssetUrl),
				});
				runtime?.free();
				runtime = new wasmModule.YoloTrackerWasm();
				await runtime.init_with_options(
					resolveWorkerAssetUrl(scope, init.modelAssetUrl),
					{
						ort,
						ortWasmPaths: resolveWorkerAssetUrl(scope, init.ortWasmPaths),
						numThreads: 1,
					},
				);
				send({ type: "ready", protocol: INFERENCE_WORKER_PROTOCOL, sessionId });
			} catch (error) {
				runtime?.free();
				runtime = null;
				fail(undefined, error, "runtime-initialization-failed");
			}
			return;
		}

		if (request.sessionId !== sessionId) return;
		if (request.type === "dispose") {
			try {
				runtime?.release();
				runtime?.free();
			} catch (error) {
				console.warn("[yolo-worker] runtime release failed:", error);
			}
			runtime = null;
			targets.clear();
			send({
				type: "disposed",
				protocol: INFERENCE_WORKER_PROTOCOL,
				sessionId,
			});
			return;
		}
		if (request.type !== "job" || !request.payload || !request.requestId)
			return;

		const requestId = request.requestId;
		try {
			const payload = request.payload;
			if (payload.op === "seed" || payload.op === "remove") {
				if (payload.op === "seed") {
					const seed = payload.seed;
					const point =
						seed.point ??
						(seed.bbox
							? {
									x: seed.bbox.x + seed.bbox.width / 2,
									y: seed.bbox.y + seed.bbox.height / 2,
								}
							: undefined);
					if (!point) throw new Error("Tracker seed requires point or bbox");
					targets.set(seed.targetId, { ...point });
				} else {
					targets.delete(payload.targetId);
				}
				send({
					type: "result",
					protocol: INFERENCE_WORKER_PROTOCOL,
					sessionId,
					requestId,
					payload: [],
				});
				return;
			}

			if (!runtime) throw new Error("YOLO runtime is not initialized");
			if (!isInferenceFrame(payload.frame))
				throw new Error("Malformed inference frame");
			const frame = payload.frame;
			const converted = await canvasFor(frame);
			try {
				const raw =
					payload.op === "step"
						? await runtime.detect_and_track_frame(converted.canvas)
						: await runtime.detect_only_frame(converted.canvas);
				const tracks = parse(raw, payload.op === "step");
				if (payload.op === "detect") {
					const detections: TrackingDetection[] = tracks.map((track) => ({
						bbox: {
							x: track.bbox[0],
							y: track.bbox[1],
							width: track.bbox[2] - track.bbox[0],
							height: track.bbox[3] - track.bbox[1],
						},
						confidence: track.score,
						classLabel: COCO[track.classId] ?? `class${track.classId}`,
					}));
					const result: TrackingDetectResult = {
						frame: frame.frame,
						time: frame.time,
						detections,
					};
					send({
						type: "result",
						protocol: INFERENCE_WORKER_PROTOCOL,
						sessionId,
						requestId,
						payload: result,
					});
				} else {
					const updates: TrackerUpdate[] = [];
					for (const [targetId, target] of targets) {
						if (target.trackId === undefined) {
							let best: RawTrack | undefined;
							let distance = Infinity;
							for (const track of tracks) {
								const candidateDistance = Math.hypot(
									target.x - (track.bbox[0] + track.bbox[2]) / 2,
									target.y - (track.bbox[1] + track.bbox[3]) / 2,
								);
								if (candidateDistance < distance) {
									distance = candidateDistance;
									best = track;
								}
							}
							if (best && distance <= 0.15) {
								target.trackId = best.trackId;
							} else {
								// Legacy pendingBindings parity: while a seeded target
								// has not yet bound to a detected track, report nothing
								// rather than lost. Reporting lost on the first frames
								// (YOLO may not have detected the object yet) tears the
								// target down before binding can ever succeed.
								continue;
							}
						}
						const track = tracks.find(
							(candidate) => candidate.trackId === target.trackId,
						);
						updates.push(
							track
								? {
										targetId,
										frame: frame.frame,
										time: frame.time,
										bbox: {
											x: track.bbox[0],
											y: track.bbox[1],
											width: track.bbox[2] - track.bbox[0],
											height: track.bbox[3] - track.bbox[1],
										},
										confidence: track.score,
										classLabel: COCO[track.classId] ?? `class${track.classId}`,
										lost: false,
									}
								: {
										targetId,
										frame: frame.frame,
										time: frame.time,
										confidence: 0,
										lost: true,
									},
						);
					}
					send({
						type: "result",
						protocol: INFERENCE_WORKER_PROTOCOL,
						sessionId,
						requestId,
						payload: updates,
					});
				}
			} finally {
				converted.close?.();
			}
		} catch (error) {
			fail(requestId, error);
		}
	};

	const onMessage = (event: MessageEvent<unknown>): void => {
		if (!isInferenceWorkerRequest(event.data)) return;
		serialize(() =>
			handle(event.data as InferenceWorkerRequest<YoloInit, Job>),
		);
	};

	scope.addEventListener("message", onMessage);
}

const workerGlobal = globalThis as typeof globalThis & {
	WorkerGlobalScope?: new () => unknown;
};
if (
	typeof self !== "undefined" &&
	workerGlobal.WorkerGlobalScope &&
	self instanceof workerGlobal.WorkerGlobalScope
) {
	installYoloTrackingWorker();
}
