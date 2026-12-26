import type {
	InferenceFrame,
	InferenceWorkerDescriptor,
	InferenceWorkerDiagnostic,
} from "@rimecut/inference-contract";
import { INFERENCE_WORKER_PROTOCOL } from "@rimecut/inference-contract";
import { notifyTrackingOnnxFrame } from "@rimecut/tracking-contract";
import type {
	TrackingDetectResult,
	TrackingDetectorInit,
	TrackingDetectorProvider,
	TrackingFrameInput,
	TrackerInit,
	TrackerProvider,
	TrackerSeed,
	TrackerUpdate,
} from "@rimecut/tracking-contract";

export const YOLOV8N_TRACKING_PROVIDER_ID = "org.rimecut.tracking-yolov8n";
export const YOLOV8N_DETECT_CAPABILITY = "compute.tracking.detect/v1";
export const YOLOV8N_TRACK_CAPABILITY = "compute.tracking.track/v1";
export const YOLOV8N_MODEL_ID = "yolov8n";
export const YOLOV8N_TRACKING_ALGORITHM = "yolov8n-track";

type YoloWorkerCapability =
	| typeof YOLOV8N_DETECT_CAPABILITY
	| typeof YOLOV8N_TRACK_CAPABILITY;

export interface YoloWorkerAssetUrls {
	readonly wasmAssetUrl: string;
	readonly modelAssetUrl: string;
	readonly ortWasmPaths: string;
}

/** Serializable runtime configuration delivered to the provider-owned Worker. */
export interface YoloWorkerInit extends YoloWorkerAssetUrls {
	readonly canvasWidth: number;
	readonly canvasHeight: number;
	readonly model?: string;
	readonly algorithm?: string;
}

export type YoloWorkerJob =
	| { readonly op: "detect"; readonly frame: InferenceFrame }
	| { readonly op: "step"; readonly frame: InferenceFrame }
	| { readonly op: "seed"; readonly seed: TrackerSeed }
	| { readonly op: "remove"; readonly targetId: string };

export interface YoloWorkerResult<TResult> {
	readonly requestId: string;
	readonly payload: TResult;
}

/**
 * Structural surface shared by the Web host's InferenceWorkerSession. Keeping
 * it here prevents this provider package from importing app-owned host code.
 */
export interface YoloWorkerSession<TPayload, TResult> {
	ready(): Promise<void>;
	submit(payload: TPayload, transfer?: readonly Transferable[]): string | null;
	subscribe(listener: (result: YoloWorkerResult<TResult>) => void): () => void;
	subscribeErrors(
		listener: (diagnostic: InferenceWorkerDiagnostic) => void,
	): () => void;
	cancel(requestId?: string): void;
	dispose(): Promise<void>;
}

export type YoloWorkerSessionFactory = <TPayload, TResult>(
	descriptor: InferenceWorkerDescriptor<YoloWorkerInit>,
) => YoloWorkerSession<TPayload, TResult>;

export interface YoloWorkerProviderOptions {
	readonly assets: YoloWorkerAssetUrls;
	readonly sessionFactory: YoloWorkerSessionFactory;
}

export interface YoloWorkerDescriptorOptions {
	readonly capability: YoloWorkerCapability;
	readonly init: YoloWorkerInit;
}

/** Creates a stable generic-host descriptor without importing the Web host. */
export function createYoloWorkerDescriptor(
	options: YoloWorkerDescriptorOptions,
): InferenceWorkerDescriptor<YoloWorkerInit> {
	const outputContract =
		options.capability === YOLOV8N_DETECT_CAPABILITY
			? "rimecut/tracking-detections/v1"
			: "rimecut/tracking-updates/v1";
	return {
		protocol: INFERENCE_WORKER_PROTOCOL,
		providerId: YOLOV8N_TRACKING_PROVIDER_ID,
		capability: options.capability,
		modelId: YOLOV8N_MODEL_ID,
		inputContract: "rimecut/tracking-frame/v1",
		outputContract,
		createWorker: () =>
			new Worker(new URL("./tracking-worker.js", import.meta.url), {
				type: "module",
			}),
		createInit: () => options.init,
		supportsCancellation: true,
		maxConcurrentJobs: 1,
		compatibility: { frameEncoding: "image-bitmap|video-frame|rgba8" },
	};
}

async function frameForWorker(
	request: TrackingFrameInput,
): Promise<InferenceFrame> {
	const source = request.source;
	if (typeof ImageBitmap !== "undefined" && source instanceof ImageBitmap) {
		return {
			kind: "image-bitmap",
			frame: request.frame,
			time: request.time,
			width: request.canvasWidth,
			height: request.canvasHeight,
			source,
		};
	}
	if (typeof VideoFrame !== "undefined" && source instanceof VideoFrame) {
		return {
			kind: "video-frame",
			frame: request.frame,
			time: request.time,
			width: request.canvasWidth,
			height: request.canvasHeight,
			source,
		};
	}
	if (typeof createImageBitmap !== "function") {
		throw new Error("YOLO Worker adapter requires createImageBitmap support");
	}
	const bitmap = await createImageBitmap(source);
	return {
		kind: "image-bitmap",
		frame: request.frame,
		time: request.time,
		width: request.canvasWidth,
		height: request.canvasHeight,
		source: bitmap,
	};
}

function transferForFrame(frame: InferenceFrame): readonly Transferable[] {
	if (frame.kind === "image-bitmap" || frame.kind === "video-frame") {
		return [frame.source];
	}
	return [frame.pixels];
}

async function submitAndAwait<TResult>(
	session: YoloWorkerSession<YoloWorkerJob, TResult>,
	job: YoloWorkerJob,
	transfer: readonly Transferable[] = [],
): Promise<TResult> {
	return submitCancellable(session, job, transfer, undefined).promise;
}

function submitCancellable<TResult>(
	session: YoloWorkerSession<YoloWorkerJob, TResult>,
	job: YoloWorkerJob,
	transfer: readonly Transferable[],
	cancelledValue: TResult | undefined,
): { promise: Promise<TResult>; cancel(): void } {
	const resultGate = Promise.withResolvers<TResult>();
	let requestId: string | null = null;
	let settled = false;
	const cleanup = () => {
		unsubscribeResult();
		unsubscribeError();
	};
	const settle = (settleResult: () => void) => {
		if (settled) return;
		settled = true;
		cleanup();
		settleResult();
	};
	const unsubscribeResult = session.subscribe((result) => {
		if (result.requestId !== requestId) return;
		settle(() => resultGate.resolve(result.payload));
	});
	const unsubscribeError = session.subscribeErrors((diagnostic) => {
		settle(() => resultGate.reject(new Error(diagnostic.message)));
	});
	requestId = session.submit(job, transfer);
	if (requestId === null) {
		settle(() =>
			resultGate.reject(new Error("YOLO inference Worker rejected the job")),
		);
	}
	return {
		promise: resultGate.promise,
		cancel() {
			if (settled) return;
			if (requestId !== null) session.cancel(requestId);
			if (cancelledValue === undefined) {
				settle(() =>
					resultGate.reject(new Error("YOLO inference Worker job cancelled")),
				);
			} else {
				settle(() => resultGate.resolve(cancelledValue));
			}
		},
	};
}

export function createYoloWorkerDetectorProvider(
	options: YoloWorkerProviderOptions,
): TrackingDetectorProvider {
	let session: YoloWorkerSession<YoloWorkerJob, TrackingDetectResult> | null =
		null;
	return {
		supportedModels: [YOLOV8N_MODEL_ID],
		async init(init: TrackingDetectorInit): Promise<void> {
			if (init.model !== YOLOV8N_MODEL_ID) {
				throw new Error(`Unsupported YOLO model: ${init.model}`);
			}
			await session?.dispose();
			const descriptor = createYoloWorkerDescriptor({
				capability: YOLOV8N_DETECT_CAPABILITY,
				init: {
					...options.assets,
					model: init.model,
					canvasWidth: 1,
					canvasHeight: 1,
				},
			});
			const nextSession = options.sessionFactory<
				YoloWorkerJob,
				TrackingDetectResult
			>(descriptor);
			session = nextSession;
			try {
				await nextSession.ready();
			} catch (error) {
				if (session === nextSession) session = null;
				await nextSession.dispose();
				throw error;
			}
		},
		async detect(request: TrackingFrameInput): Promise<TrackingDetectResult> {
			if (!session) throw new Error("YOLO Worker detector is not initialized");
			const frame = await frameForWorker(request);
			const activeSession = session;
			return await submitAndAwait(
				activeSession,
				{ op: "detect", frame },
				transferForFrame(frame),
			);
		},
		dispose(): void {
			void session?.dispose();
			session = null;
		},
	};
}

export function createYoloWorkerTrackerProvider(
	options: YoloWorkerProviderOptions,
): TrackerProvider {
	let session: YoloWorkerSession<
		YoloWorkerJob,
		readonly TrackerUpdate[]
	> | null = null;
	let controlSerial: Promise<unknown> = Promise.resolve();
	let activeStep: { cancel(): void } | null = null;
	let stepGeneration = 0;
	return {
		supportedAlgorithms: [YOLOV8N_TRACKING_ALGORITHM],
		menuOptions: [
			{
				algorithmId: YOLOV8N_TRACKING_ALGORITHM,
				label: "provider.tracking-yolov8n.model.yolov8n",
				targetKind: "region" as const,
			},
		],
		async init(init: TrackerInit): Promise<void> {
			if (init.algorithm !== YOLOV8N_TRACKING_ALGORITHM) {
				throw new Error(
					`Unsupported YOLO tracking algorithm: ${init.algorithm}`,
				);
			}
			await session?.dispose();
			const descriptor = createYoloWorkerDescriptor({
				capability: YOLOV8N_TRACK_CAPABILITY,
				init: {
					...options.assets,
					algorithm: init.algorithm,
					canvasWidth: init.canvasWidth,
					canvasHeight: init.canvasHeight,
				},
			});
			const nextSession = options.sessionFactory<
				YoloWorkerJob,
				readonly TrackerUpdate[]
			>(descriptor);
			session = nextSession;
			controlSerial = Promise.resolve();
			activeStep = null;
			stepGeneration += 1;
			try {
				await nextSession.ready();
			} catch (error) {
				if (session === nextSession) session = null;
				await nextSession.dispose();
				throw error;
			}
		},
		async addTarget(seed: TrackerSeed): Promise<void> {
			if (!session) throw new Error("YOLO Worker tracker is not initialized");
			const activeSession = session;
			const operation = submitAndAwait(activeSession, { op: "seed", seed });
			controlSerial = operation.then(
				() => undefined,
				() => undefined,
			);
			await operation;
		},
		removeTarget(targetId: string): void {
			if (!session) return;
			const activeSession = session;
			const operation = submitAndAwait(activeSession, {
				op: "remove",
				targetId,
			});
			controlSerial = operation.then(
				() => undefined,
				() => undefined,
			);
			void operation;
		},
		async step(request: TrackingFrameInput): Promise<readonly TrackerUpdate[]> {
			if (!session) throw new Error("YOLO Worker tracker is not initialized");
			const generation = ++stepGeneration;
			const frame = await frameForWorker(request);
			const isStale = () => generation !== stepGeneration || session === null;
			if (isStale()) {
				if (frame.kind === "image-bitmap") frame.source.close();
				return [];
			}
			const activeSession = session;
			await controlSerial;
			if (isStale() || session !== activeSession) {
				if (frame.kind === "image-bitmap") frame.source.close();
				return [];
			}
			activeStep?.cancel();
			const submitted = submitCancellable(
				activeSession,
				{ op: "step", frame },
				transferForFrame(frame),
				[],
			);
			activeStep = submitted;
			const result = submitted.promise.finally(() => {
				if (activeStep === submitted) activeStep = null;
			});
			result.then(notifyTrackingOnnxFrame, () => {});
			return result;
		},
		dispose(): void {
			stepGeneration += 1;
			activeStep?.cancel();
			activeStep = null;
			void session?.dispose();
			session = null;
			controlSerial = Promise.resolve();
		},
	};
}
