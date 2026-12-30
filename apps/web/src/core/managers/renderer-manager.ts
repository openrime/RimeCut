import { PanoramaSpherePreview } from "@/services/renderer/panorama-sphere-preview";
import type { EditorCore } from "@/core";
import type { RootNode } from "@/services/renderer/nodes/root-node";
import { buildScene } from "@/services/renderer/scene-builder";
import { WorkerPreviewSurfaceController } from "@/services/renderer/preview-surface-lifecycle";
import type { ExportOptions, ExportResult } from "@/lib/export";
import { resolveExportJobBackend } from "@/lib/export/availability";
import { calculateExportDimensions } from "@/lib/export/dimensions";
import { CanvasRenderer } from "@/services/renderer/canvas-renderer";
import { formatTimecode } from "rimecut-wasm";
import { writeExportBlob } from "@/lib/export/save-target";
import { OPFSAdapter } from "@/services/storage/opfs-adapter";
import { downloadBlob } from "@/utils/browser";
import { preparePixelMaskAssets } from "@/lib/pixelmask/prepare";
import { EXPORT_SAMPLE_RATE } from "@/lib/media/audio";
import { calculateTotalDuration } from "@/lib/timeline";
import { featureRegistry } from "@/lib/plugins/registry";
import { getMainScene } from "@/lib/scenes";
import { TICKS_PER_SECOND } from "@/lib/wasm";
import { projectTimelineScenePayloads } from "./headless-project-adapter";
import type { PresentedSourceFrame } from "@/services/renderer/source-frame-observation";
import { isOnlineCalibrationDebugEnabled } from "@/lib/panorama/online-calibration-debug";
import {
	acquireEditorOperationLock,
	isEditorOperationLocked,
} from "@/lib/editor-operation-lock";

type SnapshotResult =
	| { success: true; blob: Blob; filename: string }
	| { success: false; error: string };

export type PreviewFrameCapture =
	| { success: true; canvas: HTMLCanvasElement; time: number; revision: string }
	| { success: false; error: string };

export class RendererManager {
	readonly panoramaSphere = new PanoramaSpherePreview();
	readonly previewSurface = new WorkerPreviewSurfaceController();
	private renderTree: RootNode | null = null;
	private renderTreeInputs: readonly unknown[] | null = null;
	private readonly previewTreeRevisions = new WeakMap<RootNode, string>();
	private _isDegraded = false;
	private _renderVersion = 0;
	private _isExporting = false;
	private listeners = new Set<() => void>();
	private readonly sourceFrameListeners = new Set<() => void>();

	/** Decoded source sample behind the most recently presented frame. */
	private sourceFrames = new Map<string, PresentedSourceFrame>();
	private calibrationPresentation: {
		traceId: string;
		mediaId: string;
		elementId: string;
		startedAt: number;
		committedAt?: number;
		mediaAssets?: readonly unknown[];
	} | null = null;

	/** Arm first-present tracking for one committed online calibration result. */
	beginCalibrationPresentation(
		traceId: string,
		mediaId: string,
		elementId: string,
		startedAt: number,
	): void {
		this.calibrationPresentation = { traceId, mediaId, elementId, startedAt };
	}

	/** The asset list identity observed after commit fences out stale frames. */
	markCalibrationCommitted(
		traceId: string,
		mediaAssets: readonly unknown[],
	): void {
		if (this.calibrationPresentation?.traceId !== traceId) return;
		this.calibrationPresentation.committedAt = performance.now();
		this.calibrationPresentation.mediaAssets = mediaAssets;
	}

	cancelCalibrationPresentation(traceId: string): void {
		if (this.calibrationPresentation?.traceId === traceId)
			this.calibrationPresentation = null;
	}

	/**
	 * Logs commit→present latency once the calibrated frame actually reaches a surface.
	 * `mediaAssets` is the asset list observed for the presented frame, so the check
	 * stays on the committed identity instead of reading editor media again.
	 */
	recordCalibrationPresentation(
		mediaAssets: readonly unknown[],
		frames: readonly PresentedSourceFrame[],
	): void {
		const pending = this.calibrationPresentation;
		if (
			!pending?.committedAt ||
			pending.mediaAssets !== mediaAssets ||
			!frames.some((frame) => frame.elementId === pending.elementId)
		)
			return;
		if (isOnlineCalibrationDebugEnabled())
			console.info("[online-calibration] first-present-timing", {
				traceId: pending.traceId,
				mediaId: pending.mediaId,
				commitToPresentMs: performance.now() - pending.committedAt,
				startToPresentMs: performance.now() - pending.startedAt,
			});
		this.calibrationPresentation = null;
	}

	recordPresentedSourceFrames(frames: readonly PresentedSourceFrame[]): void {
		this.sourceFrames.clear();
		for (const frame of frames) this.sourceFrames.set(frame.elementId, frame);
		// Presented samples are editor-independent; media state is only read when a
		// committed calibration presentation is still waiting for its first frame.
		if (this.calibrationPresentation?.committedAt)
			this.recordCalibrationPresentation(this.editor.media.getAssets(), frames);
		for (const listener of this.sourceFrameListeners) listener();
	}

	getPresentedSourceFrame(elementId: string): PresentedSourceFrame | undefined {
		return this.sourceFrames.get(elementId);
	}

	/** Per-present observations do not invalidate general editor state. */
	subscribePresentedSourceFrames(listener: () => void): () => void {
		this.sourceFrameListeners.add(listener);
		return () => this.sourceFrameListeners.delete(listener);
	}

	constructor(private editor: EditorCore) {}

	get isDegraded(): boolean {
		return this._isDegraded;
	}

	get renderVersion(): number {
		return this._renderVersion;
	}

	/** Content identity for asynchronous snapshots; redraws alone do not change it. */
	get contentRevision(): string {
		return this.renderContentRevision(true);
	}

	private renderContentRevision(includePanoramaPreview: boolean): string {
		const project = this.editor.project.getActive();
		return JSON.stringify([
			project.metadata.id,
			this.editor.scenes.getVersion(),
			this.editor.timeline.getVersion({ includePanoramaPreview }),
			project.settings.canvasSize,
			project.settings.background,
			includePanoramaPreview
				? [...this.editor.timeline.getPanoramaPreviewOverrides()]
				: null,
		]);
	}

	get isExporting(): boolean {
		return this._isExporting;
	}

	invalidate(): void {
		this._renderVersion++;
	}

	setDegraded(degraded: boolean): void {
		if (this._isDegraded === degraded) return;
		this._isDegraded = degraded;
		this.notify();
	}

	/** Preview and capture share one content cache; playhead is a frame input. */
	getPreviewRenderTree(): RootNode | null {
		const project = this.editor.project.getActiveOrNull();
		if (!project) {
			this.renderTree = null;
			this.renderTreeInputs = null;
			return null;
		}
		const tracks =
			this.editor.timeline.getPreviewTracks() ??
			this.editor.scenes.getActiveScene().tracks;
		const mediaAssets = this.editor.media.getAssets();
		const overrides = this.editor.timeline.getPanoramaPreviewOverrides();
		const inputs = [
			this.contentRevision,
			mediaAssets,
			tracks,
			this.editor.timeline.getTotalDuration(),
			project.metadata.id,
			JSON.stringify(project.settings.canvasSize),
			JSON.stringify(project.settings.background),
			JSON.stringify([...overrides]),
		];
		if (this.renderTreeInputs?.every((value, index) => value === inputs[index]))
			return this.renderTree;
		this.renderTree = buildScene({
			tracks,
			mediaAssets,
			duration: this.editor.timeline.getTotalDuration(),
			canvasSize: project.settings.canvasSize,
			background: project.settings.background,
			projectId: project.metadata.id,
			isPreview: true,
			panoramaPreviewOverrides: new Map(
				[...overrides].map(([id, value]) => [id, { ...value }]),
			),
		});
		this.previewTreeRevisions.set(
			this.renderTree,
			this.renderContentRevision(false),
		);
		this.renderTreeInputs = inputs;
		return this.renderTree;
	}

	/**
	 * Present the camera sample already prepared by this serial preview owner.
	 * Camera rAFs must not starve async preparation; scene edits and media
	 * replacement still retire the frame. Snapshot capture uses contentRevision.
	 */
	canPresentPreviewRenderTree(tree: RootNode): boolean {
		const current = this.getPreviewRenderTree();
		return (
			current !== null &&
			this.previewTreeRevisions.has(tree) &&
			this.previewTreeRevisions.get(tree) ===
				this.previewTreeRevisions.get(current) &&
			tree.params.mediaAssets === current.params.mediaAssets
		);
	}

	async saveSnapshot(): Promise<{ success: boolean; error?: string }> {
		const snapshot = await this.createSnapshot();
		if (!snapshot.success) return snapshot;
		downloadBlob({ blob: snapshot.blob, filename: snapshot.filename });
		return { success: true };
	}

	async copySnapshot(): Promise<{ success: boolean; error?: string }> {
		if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
			return {
				success: false,
				error: "Clipboard image copy is not supported in this browser",
			};
		}
		const snapshot = await this.createSnapshot();
		if (!snapshot.success) return snapshot;
		try {
			await navigator.clipboard.write([
				new ClipboardItem({
					[snapshot.blob.type || "image/png"]: snapshot.blob,
				}),
			]);
			return { success: true };
		} catch (error) {
			console.error("Copy snapshot failed:", error);
			return {
				success: false,
				error: error instanceof Error ? error.message : "Unknown error",
			};
		}
	}

	async capturePreviewFrame(): Promise<PreviewFrameCapture> {
		if (isEditorOperationLocked())
			return { success: false, error: "Editor is busy. Please try again." };
		const releaseLock = acquireEditorOperationLock();
		try {
			const renderTree = this.getPreviewRenderTree();
			const activeProject = this.editor.project.getActive();
			if (!renderTree || !activeProject)
				return { success: false, error: "No project or scene to capture" };
			if (this.editor.timeline.getTotalDuration() === 0)
				return { success: false, error: "Project is empty" };
			const { canvasSize, fps } = activeProject.settings;
			const currentTime = this.editor.playback.getCurrentTime();
			const lastFrameTime = this.editor.timeline.getLastFrameTime();
			const time =
				Number.isFinite(currentTime) && Number.isFinite(lastFrameTime)
					? Math.max(0, Math.min(currentTime, lastFrameTime))
					: 0;
			const revision = this.contentRevision;
			const tracks =
				this.editor.timeline.getPreviewTracks() ??
				this.editor.scenes.getActiveScene().tracks;
			await preparePixelMaskAssets({
				projectId: activeProject.metadata.id,
				tracks,
				strict: true,
			});
			if (
				this.contentRevision !== revision ||
				this.getPreviewRenderTree() !== renderTree ||
				this.editor.playback.getCurrentTime() !== currentTime
			)
				return {
					success: false,
					error:
						"Preview changed while preparing the snapshot. Please try again.",
				};
			const renderer = new CanvasRenderer({
				width: canvasSize.width,
				height: canvasSize.height,
				fps,
			});
			const canvas = document.createElement("canvas");
			canvas.width = canvasSize.width;
			canvas.height = canvasSize.height;
			try {
				await renderer.renderToCanvasAsync({
					node: renderTree,
					time,
					targetCanvas: canvas,
				});
			} finally {
				renderer.dispose();
			}
			if (
				this.contentRevision !== revision ||
				this.getPreviewRenderTree() !== renderTree ||
				this.editor.playback.getCurrentTime() !== currentTime
			)
				return {
					success: false,
					error: "Preview changed while capturing. Please try again.",
				};
			return { success: true, canvas, time, revision };
		} catch (error) {
			return {
				success: false,
				error:
					error instanceof Error ? error.message : "Snapshot capture failed",
			};
		} finally {
			releaseLock();
		}
	}

	private async createSnapshot(): Promise<SnapshotResult> {
		try {
			const capture = await this.capturePreviewFrame();
			if (!capture.success) return capture;
			const { canvas: tempCanvas, time: renderTime } = capture;
			const activeProject = this.editor.project.getActive();
			const { fps } = activeProject.settings;
			const blob = await new Promise<Blob | null>((resolve) =>
				tempCanvas.toBlob(resolve, "image/png"),
			);
			if (!blob) return { success: false, error: "Failed to create image" };
			const formattedTimecode = formatTimecode({ time: renderTime, rate: fps });
			if (!formattedTimecode)
				return { success: false, error: "Failed to format snapshot timecode" };
			const timecode = formattedTimecode.replace(/:/g, "-");
			const safeName =
				activeProject.metadata.name.replace(/[<>:"/\\|?*]/g, "-").trim() ||
				"snapshot";
			return { success: true, blob, filename: `${safeName}-${timecode}.png` };
		} catch (error) {
			console.error("Snapshot capture failed:", error);
			return {
				success: false,
				error: error instanceof Error ? error.message : "Unknown error",
			};
		}
	}

	async exportProject({
		options,
		onProgress,
		onCancel,
	}: {
		options: ExportOptions;
		onProgress?: ({ progress }: { progress: number }) => void;
		onCancel?: () => boolean;
	}): Promise<ExportResult> {
		const session = this.editor.getHeadlessSession();
		if (!session)
			return {
				success: false,
				error: "Export requires an active headless session",
			};
		const activeProject = this.editor.project.getActive();
		const document = await session.snapshot();
		const scenes = projectTimelineScenePayloads(document);
		const capturedScene =
			options.sceneId === undefined
				? getMainScene({ scenes })
				: scenes.find((scene) => scene.id === options.sceneId);
		if (!capturedScene)
			return {
				success: false,
				errorCode:
					options.sceneId === undefined
						? "main-scene-not-found"
						: "scene-not-found",
				error:
					options.sceneId === undefined
						? "Main Scene is missing"
						: "Export scene is missing from the captured document",
			};
		const duration = calculateTotalDuration({ tracks: capturedScene.tracks });
		if (duration <= 0)
			return {
				success: false,
				errorCode: capturedScene.isMain ? "main-scene-empty" : "scene-empty",
				error: capturedScene.isMain
					? "Main Scene is empty. Add content to Main Scene before exporting the project."
					: "Cannot export an empty scene",
			};
		const settings = document.renderSettings;
		if (!settings)
			return { success: false, error: "Project render settings are missing" };
		const fps = options.fps ?? {
			numerator: document.timeline.frameRateNumerator,
			denominator: document.timeline.frameRateDenominator,
		};
		const height = options.resolutionHeight ?? settings.height;
		const jobId = `export-${crypto.randomUUID()}`;
		const extension = options.format === "mp4-hevc" ? "mp4" : options.format;
		const outputKey = `${jobId}.${extension}`;
		const locator = `${document.projectId}/${outputKey}`;
		const router = featureRegistry.getCodecBackendRouter();
		const codecSnapshot = router.getSnapshot();
		const activeBackend = codecSnapshot.selected
			? router.get(codecSnapshot.selected)
			: undefined;
		const exportDimensions = calculateExportDimensions({
			resolutionHeight: height,
			renderWidth: settings.width,
			renderHeight: settings.height,
		});
		const { backend: encodeBackend } = resolveExportJobBackend({
			snapshot: codecSnapshot,
			backendBinding: activeBackend?.binding,
			format: options.format,
			width: exportDimensions.width,
			height: exportDimensions.height,
			includeAudio: options.includeAudio === true,
			explicitBackend: options.backend,
		});
		const request = {
			sessionId: session.describe().sessionId,
			jobId,
			sceneId: capturedScene.id,
			destination: {
				mediaId: jobId,
				kind: "pool" as const,
				locator,
				mimeType: "video/mp4",
			},
			startMicroseconds: 0,
			endMicroseconds: Math.round((duration * 1_000_000) / TICKS_PER_SECOND),
			documentRevision: document.revision.counter,
			encoderConfig: {
				format: options.format,
				quality: options.quality,
				fps,
				includeAudio: options.includeAudio === true,
				resolutionHeight: height,
				audioSampleRate: EXPORT_SAMPLE_RATE,
				...(encodeBackend ? { backend: encodeBackend } : {}),
			},
		};
		const job = session.export(request);
		this._isExporting = true;
		const subscription = job.progress((update) => {
			onProgress?.({
				progress:
					update.totalMicroseconds > 0
						? update.completedMicroseconds / update.totalMicroseconds
						: 0,
			});
		});
		let cancelRequested = false;
		const cancelTimer = setInterval(() => {
			if (!cancelRequested && onCancel?.()) {
				cancelRequested = true;
				void job.cancel();
			}
		}, 100);
		let retainOutput = false;
		try {
			const result = await job.result();
			if (result.status !== "succeeded") {
				return {
					success: false,
					cancelled: result.status === "cancelled",
					error: result.error?.message,
				};
			}
			const file = await new OPFSAdapter(document.projectId).get(outputKey);
			if (!file || file.size !== result.output?.byteLength) {
				return {
					success: false,
					error:
						"Export output could not be read from the committed destination",
				};
			}
			if (options.saveTarget)
				await writeExportBlob({ target: options.saveTarget, blob: file });
			const outputSize = file.size;
			let outputFile: File | null = file;
			retainOutput = true;
			return {
				success: true,
				output: {
					filename: `${activeProject.metadata.name}${options.sceneId === undefined ? "" : `-${capturedScene.name}`}.${extension}`,
					mimeType: result.output.mimeType,
					byteLength: () => outputSize,
					toBlob: async () => {
						if (!outputFile) throw new Error("Export output is closed");
						return outputFile;
					},
					// The pool destination is committed output, not scratch. Removing it
					// invalidates the File still being consumed by the browser download.
					close: async () => {
						outputFile = null;
					},
					discard: async () => {
						outputFile = null;
						await new OPFSAdapter(document.projectId).remove(outputKey);
					},
				},
			};
		} catch (error) {
			return {
				success: false,
				error: error instanceof Error ? error.message : String(error),
			};
		} finally {
			clearInterval(cancelTimer);
			try {
				subscription.unsubscribe();
				if (!retainOutput)
					await new OPFSAdapter(document.projectId).remove(outputKey);
			} finally {
				this._isExporting = false;
			}
		}
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private notify(): void {
		for (const fn of this.listeners) {
			fn();
		}
	}
}
