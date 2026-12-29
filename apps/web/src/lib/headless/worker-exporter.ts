import type {
	EngineError,
	ExportJob,
	ExportJobRequest,
	ExportJobStatus,
	ExportProgressUpdate,
	ExportResult,
	ProjectDocument,
} from "@rimecut/api/headless";
import type { ExportJobFactory } from "@rimecut/api/headless/host";
import type { FrameRate } from "rimecut-wasm";
import {
	ExportJobController as WasmExportJobController,
	initializeGpu,
} from "rimecut-wasm";
import type { ExportFormat, ExportQuality } from "@/lib/export";
import { calculateExportDimensions } from "@/lib/export/dimensions";
import { createStreamingExportDestination } from "@/lib/export/streaming-output";
import type { StreamingExportOutput } from "@/lib/export/streaming-output";
import { createPageExportAudioSource } from "./export-audio";
import type { ExportAudioFactory, ExportAudioSource } from "./export-audio";
import type { MediaAsset } from "@/lib/media/types";
import type { TScene } from "@/lib/timeline/types";
import { OPFSAdapter } from "@/services/storage/opfs-adapter";
import {
	SceneExporter,
	resolveEncoderSize,
} from "../../services/renderer/scene-exporter";
import { HostSceneResources } from "@/services/renderer/scene-frame-host";
import { compositorHost } from "@/services/renderer/compositor/compositor-host";
import { prepareWorkerSceneFrame } from "./worker-frame-evaluator";
import { getWorkerExportContext } from "./worker-export-context";
import type { WorkerExportFrameRuntimes } from "./worker-export-context";
import { HostTextureRasterizer } from "@/services/renderer/scene-rasterizer";
import { VideoCache } from "../../services/video-cache/service";

interface ExportControllerSnapshot {
	status: ExportJobStatus;
	completedMicroseconds: number;
	totalMicroseconds: number;
	error?: EngineError | null;
	result?: ExportResult;
}

interface ExportControllerAction {
	kind: string;
	actionId?: number;
}

function readSnapshot(
	controller: WasmExportJobController,
): ExportControllerSnapshot {
	return JSON.parse(controller.snapshotJson()) as ExportControllerSnapshot;
}

function readAction(
	controller: WasmExportJobController,
): ExportControllerAction {
	return JSON.parse(controller.nextActionJson()) as ExportControllerAction;
}

/**
 * The Rust controller binds the request revision and the active codec
 * provider identity before any host IO. Construct it synchronously so a
 * binding failure is a Session factory failure with the same failed
 * progress/status/result, never a queued job whose host setup was skipped.
 */
export function createWorkerExportJob(
	{
		request,
		document: authoredDocument,
		providerSet,
	}: Parameters<ExportJobFactory>[0],
	createExportAudio: ExportAudioFactory = createPageExportAudioSource,
): ExportJob {
	// This is an execution snapshot only. Fallback identities must reach the
	// controller and renderer without replacing the project's authored pins.
	const document: ProjectDocument = {
		...authoredDocument,
		providers: providerSet,
	};
	const controller = new WasmExportJobController(
		JSON.stringify(request),
		JSON.stringify(document),
	);
	const abort = new AbortController();
	const listeners = new Set<(update: ExportProgressUpdate) => void>();
	const { mediaAssets, frameRuntimes } = getWorkerExportContext();
	const initial = readSnapshot(controller);
	let latest: ExportProgressUpdate = {
		jobId: request.jobId,
		status: initial.status,
		completedMicroseconds: initial.completedMicroseconds,
		totalMicroseconds: initial.totalMicroseconds,
		error: initial.error ?? undefined,
	};
	let resultPromise: Promise<ExportResult> | null = null;
	const abortFromRequest = (): void => abort.abort(request.signal?.reason);
	request.signal?.addEventListener("abort", abortFromRequest, { once: true });
	if (request.signal?.aborted) abortFromRequest();
	const start = (): Promise<ExportResult> => {
		if (resultPromise) return resultPromise;
		resultPromise = runWorkerExport(
			document,
			request,
			mediaAssets,
			abort.signal,
			(update) => {
				latest = update;
				for (const listener of listeners) listener(update);
			},
			createExportAudio,
			controller,
			frameRuntimes,
		).finally(() =>
			request.signal?.removeEventListener("abort", abortFromRequest),
		);
		return resultPromise;
	};
	return {
		jobId: request.jobId,
		get status() {
			return latest.status;
		},
		async cancel() {
			abort.abort();
			await start();
		},
		progress(listener) {
			listeners.add(listener);
			listener(latest);
			return { unsubscribe: () => listeners.delete(listener) };
		},
		result: start,
	};
}

export interface WorkerExportSettings {
	format: ExportFormat;
	quality: ExportQuality;
	fps: FrameRate;
	includeAudio: boolean;
	width: number;
	height: number;
	positionScale: number;
}

export async function resolveWorkerExportSettings({
	document,
	request,
}: {
	document: ProjectDocument;
	request: ExportJobRequest;
}): Promise<WorkerExportSettings> {
	const settings = document.renderSettings;
	if (!settings) throw new Error("project renderSettings are missing");
	const config = request.encoderConfig ?? {};
	const format = config.format === "mp4-hevc" ? "mp4-hevc" : "mp4";
	const quality =
		config.quality === "high" || config.quality === "efficient"
			? config.quality
			: "balanced";
	const fps = isFrameRate(config.fps)
		? config.fps
		: {
				numerator: document.timeline.frameRateNumerator,
				denominator: document.timeline.frameRateDenominator,
			};
	const resolutionHeight =
		typeof config.resolutionHeight === "number"
			? config.resolutionHeight
			: settings.height;
	const targetSize =
		typeof config.width === "number" &&
		typeof config.height === "number" &&
		config.width > 0 &&
		config.height > 0
			? { width: config.width, height: config.height }
			: calculateExportDimensions({
					resolutionHeight,
					renderWidth: settings.width,
					renderHeight: settings.height,
				});
	const exportCanvasSize = await resolveEncoderSize({
		width: targetSize.width,
		height: targetSize.height,
		format,
	});
	return {
		format,
		quality,
		fps,
		includeAudio: config.includeAudio === true,
		width: exportCanvasSize.width,
		height: exportCanvasSize.height,
		positionScale: exportCanvasSize.width / settings.width,
	};
}

function isFrameRate(value: unknown): value is FrameRate {
	if (!value || typeof value !== "object") return false;
	const candidate = value as { numerator?: unknown; denominator?: unknown };
	return (
		typeof candidate.numerator === "number" &&
		typeof candidate.denominator === "number" &&
		candidate.denominator > 0
	);
}
export async function runWorkerExport(
	document: ProjectDocument,
	request: ExportJobRequest,
	mediaAssets: readonly MediaAsset[],
	signal: AbortSignal,
	onProgress?: (update: ExportProgressUpdate) => void,
	createExportAudio: ExportAudioFactory = createPageExportAudioSource,
	controller?: WasmExportJobController,
	frameRuntimes: WorkerExportFrameRuntimes = {},
): Promise<ExportResult> {
	const jobController =
		controller ??
		new WasmExportJobController(
			JSON.stringify(request),
			JSON.stringify(document),
		);
	let resources: HostSceneResources | null = null;
	let rasterizer: HostTextureRasterizer | null = null;
	let audioSource: ExportAudioSource | null = null;
	let output: StreamingExportOutput | null = null;
	let outputDirectory: string | null = null;
	let outputKey: string | null = null;
	let exporter: SceneExporter | null = null;
	const exportCache = VideoCache.createExportSession({
		getWebSdrColorSpace: (mediaId) =>
			mediaAssets.find((asset) => asset.id === mediaId)?.decodeStrategy
				?.webSdrColorSpace,
	});
	let committed = false;
	let cleaned = false;

	/** Release every partially acquired host resource exactly once. Cleanup
	 * failures are best effort: they must never replace the terminal result
	 * Rust already decided nor stop the remaining releases. */
	const cleanupHost = async (): Promise<void> => {
		if (cleaned) return;
		cleaned = true;
		const ownedOutput = output;
		output = null;
		if (ownedOutput) {
			try {
				await ownedOutput.discard();
			} catch {}
			if (!committed && outputDirectory !== null && outputKey !== null) {
				try {
					await new OPFSAdapter(outputDirectory).remove(outputKey);
				} catch {}
			}
		}
		const ownedRasterizer = rasterizer;
		rasterizer = null;
		if (ownedRasterizer) {
			try {
				ownedRasterizer.free();
			} catch {}
		}
		const ownedResources = resources;
		resources = null;
		if (ownedResources) {
			try {
				ownedResources.dispose();
				// Provider finalize must drain before the export surface's GPU
				// namespaces are gone; `dispose` enqueues that ordering.
				await ownedResources.whenDisposed();
			} catch {}
		}
		try {
			await exportCache.dispose();
		} catch (error) {
			console.error("Worker export codec cleanup failed", error);
		}
		const ownedAudio = audioSource;
		audioSource = null;
		if (ownedAudio) {
			try {
				await ownedAudio.dispose();
			} catch {}
		}
	};

	const cancel = (): void => {
		jobController.requestCancel();
		exporter?.cancel();
	};

	const terminalResult = (): ExportResult => {
		const snapshot = readSnapshot(jobController);
		if (!snapshot.result)
			throw new Error("Rust export controller ended without a terminal result");
		onProgress?.({
			jobId: request.jobId,
			status: snapshot.status,
			completedMicroseconds: snapshot.completedMicroseconds,
			totalMicroseconds: snapshot.totalMicroseconds,
			error: snapshot.result.error,
		});
		committed = snapshot.result.status === "succeeded";
		return snapshot.result;
	};

	/**
	 * Report any host failure (including setup failures) through the Rust
	 * initialize/failure/drain protocol. The host releases its own IO while
	 * draining; Rust remains the sole owner of the terminal result.
	 */
	const failController = async (error: unknown): Promise<ExportResult> => {
		const message = error instanceof Error ? error.message : String(error);
		for (let step = 0; step < 4; step += 1) {
			const action = readAction(jobController);
			if (action.kind === "complete") return terminalResult();
			if (action.actionId === undefined) {
				throw new Error("Rust export action omitted action id");
			}
			if (action.kind === "drain") {
				await cleanupHost();
				jobController.acknowledgeJson(
					JSON.stringify({ actionId: action.actionId }),
				);
				continue;
			}
			jobController.acknowledgeJson(
				JSON.stringify({
					actionId: action.actionId,
					error: message,
				}),
			);
		}
		throw new Error("Rust export controller did not reach a terminal result");
	};

	signal.addEventListener("abort", cancel, { once: true });
	try {
		if (signal.aborted) cancel();
		const initialize = readAction(jobController);
		if (initialize.kind === "complete") return terminalResult();
		if (initialize.kind !== "initialize") {
			throw new Error(
				`Rust export controller requested ${initialize.kind} before initialization`,
			);
		}
		const running = readSnapshot(jobController);
		onProgress?.({
			jobId: request.jobId,
			status: running.status,
			completedMicroseconds: running.completedMicroseconds,
			totalMicroseconds: running.totalMicroseconds,
			error: running.error ?? undefined,
		});

		// All fallible host setup runs only after Rust requested Initialize.
		const sceneRef = document.scenes.find(
			(scene) => scene.sceneId === request.sceneId,
		);
		if (!sceneRef) throw new Error(`scene not found: ${request.sceneId}`);
		const settings = await resolveWorkerExportSettings({ document, request });
		if (signal.aborted) throw new Error("export cancelled during host setup");
		const ownedResources = new HostSceneResources({ videoCache: exportCache });
		resources = ownedResources;
		const ownedRasterizer = new HostTextureRasterizer();
		rasterizer = ownedRasterizer;
		const sceneFrameBase = {
			payload: sceneRef.payload,
			width: settings.width,
			height: settings.height,
			positionScale: settings.positionScale,
			background: document.renderSettings?.background,
		};
		const prepareFrame = (timeTicks: number) => {
			exportCache.beginFrame?.();
			return prepareWorkerSceneFrame(
				{ ...sceneFrameBase, time: timeTicks },
				mediaAssets,
				{
					...frameRuntimes,
					videoCache: exportCache,
					rasterizer: ownedRasterizer,
					projectId: document.projectId,
					exact: true,
					strictMotionGauges: true,
					resources: ownedResources,
					runProgramPasses: (submission, textures) =>
						compositorHost.runProgramPasses(submission, textures),
				},
			);
		};
		if (settings.includeAudio) {
			const sampleRate =
				typeof request.encoderConfig?.audioSampleRate === "number"
					? request.encoderConfig.audioSampleRate
					: document.timeline.sampleRate;
			audioSource = await createExportAudio({
				jobId: request.jobId,
				tracks: (sceneRef.payload as unknown as TScene).tracks,
				mediaAssets,
				sampleRate,
			});
		}
		if (signal.aborted) throw new Error("export cancelled during host setup");
		if (request.destination.kind !== "pool")
			throw new Error("Web Worker export destination must use pool storage");
		const separator = request.destination.locator.lastIndexOf("/");
		if (separator < 1)
			throw new Error("pool export locator must be directory/key");
		// An export-only fallback Session has no attached preview surface;
		// initialize the same Worker-local GPU singleton before composing.
		await initializeGpu();
		const destinationDirectory = request.destination.locator.slice(
			0,
			separator,
		);
		const destinationKey = request.destination.locator.slice(separator + 1);
		outputDirectory = destinationDirectory;
		outputKey = destinationKey;
		const projectName =
			document.metadata.title.replace(/[^a-zA-Z0-9-_]/g, "_") || "export";
		const destination = await createStreamingExportDestination({
			format: settings.format,
			projectName: `${projectName}-${request.jobId}`,
		});
		const ownedOutput = destination.output;
		output = ownedOutput;
		if (signal.aborted) throw new Error("export cancelled during host setup");
		exporter = new SceneExporter({
			width: settings.width,
			height: settings.height,
			fps: settings.fps,
			format: settings.format,
			quality: settings.quality,
			shouldIncludeAudio: settings.includeAudio,
			audioSource: audioSource ?? undefined,
			positionScale: settings.positionScale,
			prepareFrame,
			afterFrame: () =>
				exportCache.retireUnusedAfterFrame?.() ?? Promise.resolve(),
			target: destination.writable,
			output: ownedOutput,
			finalizeOutput: async () => {
				const blob = await ownedOutput.toBlob();
				await new OPFSAdapter(destinationDirectory).set(
					destinationKey,
					new File([blob], destinationKey, {
						type: request.destination.mimeType ?? "video/mp4",
					}),
				);
				await ownedOutput.close();
			},
		});
		exporter.on("progress", () => {
			const snapshot = readSnapshot(jobController);
			onProgress?.({
				jobId: request.jobId,
				status: snapshot.status,
				completedMicroseconds: snapshot.completedMicroseconds,
				totalMicroseconds: snapshot.totalMicroseconds,
				error: snapshot.error ?? undefined,
			});
		});
		await exporter.export({ controller: jobController });
		return terminalResult();
	} catch (error) {
		return await failController(error);
	} finally {
		signal.removeEventListener("abort", cancel);
		await cleanupHost();
		jobController.free();
	}
}
