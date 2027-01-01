import type { FrameRate } from "rimecut-wasm";
import type { PreparedSceneFrame } from "./scene-frame-adapter";
import {
	HostSceneResources,
	dispatchFramePresented,
	dispatchFramePresentedAsync,
	type PrepareHostSceneFrameOptions,
	prepareHostSceneFrame,
} from "./scene-frame-host";
import { HostTextureRasterizer } from "./scene-rasterizer";
import type { RootNode } from "./nodes/root-node";
import { compositorHost } from "./compositor/compositor-host";
import type { ExportFrameLease } from "./compositor/compositor-host";
import type {
	FrameDescriptor,
	TextureUploadDescriptor,
} from "./compositor/types";

export type PreparedCanvasFrame = {
	frame: FrameDescriptor;
	textures: TextureUploadDescriptor[];
};

export type CanvasRenderResult = boolean | Promise<boolean>;

export type CanvasRendererParams = {
	width: number;
	height: number;
	fps: FrameRate;
};

/**
 * Every render entry point owes its prepared frame exactly one presented
 * dispatch, keyed by the frame identity prepare registered. The compositor's
 * own result is forwarded verbatim: `false` means the frame was dropped and
 * no presentation happened. Failures report `false` before propagating the
 * error, so provider history barriers settle without reporting a failed frame
 * as shown.
 *
 * Surfaces that present outside the host compositor (a native Session handing
 * frames straight to its own texture store) call this directly after their own
 * render result, so every prepared frame still gets exactly one dispatch.
 */
export function presentPreparedFrame(
	preparedFrame: PreparedCanvasFrame,
	presented: boolean,
): boolean {
	dispatchFramePresented(preparedFrame, presented, (submission) =>
		compositorHost.runProgramPasses(submission),
	);
	return presented;
}

export async function presentPreparedFrameAsync(
	preparedFrame: PreparedCanvasFrame,
	presented: boolean,
): Promise<boolean> {
	await dispatchFramePresentedAsync(preparedFrame, presented, (submission) =>
		compositorHost.runProgramPasses(submission),
	);
	return presented;
}

export class CanvasRenderer {
	canvas: OffscreenCanvas | HTMLCanvasElement;
	context: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
	width: number;
	height: number;
	fps: FrameRate;
	positionScale = 1;
	private readonly sceneRasterizer = new HostTextureRasterizer();
	private readonly sceneResources = new HostSceneResources();
	private readonly preparedEpochs = new WeakMap<PreparedCanvasFrame, number>();

	constructor({ width, height, fps }: CanvasRendererParams) {
		this.width = width;
		this.height = height;
		this.fps = fps;
		try {
			this.canvas = new OffscreenCanvas(width, height);
		} catch {
			this.canvas = document.createElement("canvas");
			this.canvas.width = width;
			this.canvas.height = height;
		}
		const context = this.canvas.getContext("2d");
		if (!context) throw new Error("Failed to get canvas context");
		this.context = context as
			| OffscreenCanvasRenderingContext2D
			| CanvasRenderingContext2D;
	}

	setPreviewSessionId(id: string | undefined): void {
		this.sceneResources.previewSessionId = id;
	}

	getOutputCanvas(): HTMLCanvasElement {
		compositorHost.ensureInitialized({
			width: this.width,
			height: this.height,
		});
		return compositorHost.getCanvas();
	}

	dispose(): void {
		this.sceneRasterizer.free();
		this.sceneResources.dispose();
	}

	async prepareAsync({
		node,
		time,
		canvas2d = false,
		projectCover = false,
		exact = !node.params.isPreview,
		panoramaSphere,
		panoramaOutputTapRequested,
		previewCaptureKey,
	}: {
		node: RootNode;
		time: number;
		canvas2d?: boolean;
		projectCover?: boolean;
		exact?: boolean;
		panoramaSphere?: PrepareHostSceneFrameOptions["panoramaSphere"];
		panoramaOutputTapRequested?: boolean;
		previewCaptureKey?: string;
	}): Promise<PreparedSceneFrame> {
		// A codec switch can replace the compositor without replacing this
		// renderer. Plugin capture/readback happens during prepare, before the
		// render path gets a chance to initialize the new owner.
		if (!canvas2d) {
			await compositorHost.ensureInitialized({
				width: this.width,
				height: this.height,
			});
		}
		const resourceEpoch = compositorHost.resourceEpoch;
		const {
			scenePayload,
			mediaAssets,
			background,
			frameContributions,
			projectId,
			panoramaPreviewOverrides,
		} = node.params;
		const prepared = await prepareHostSceneFrame(
			{
				payload: scenePayload,
				time,
				width: this.width,
				height: this.height,
				positionScale: this.positionScale,
				background,
			},
			mediaAssets,
			{
				rasterizer: this.sceneRasterizer,
				independentWebCover: projectCover && !compositorHost.nativeGpu,
				resources: this.sceneResources,
				frameContributions,
				projectId,
				exact,
				panoramaPreviewOverrides,
				panoramaSphere,
				panoramaOutputTapRequested,
				previewCaptureKey:
					!canvas2d && compositorHost.nativeGpu ? previewCaptureKey : undefined,
				canvas2d,
				runProgramPasses: (submission, textures, runOptions) =>
					compositorHost.runProgramPasses(
						submission,
						textures,
						!canvas2d && !exact && !projectCover && compositorHost.nativeGpu
							? runOptions
							: undefined,
					),
			},
		);
		this.preparedEpochs.set(prepared, resourceEpoch);
		return prepared;
	}

	renderPrepared(
		preparedFrame: PreparedCanvasFrame,
		onSubmitted?: () => void,
		options?: { readonly awaitPresented?: boolean },
	): CanvasRenderResult {
		const dispatchPresented = options?.awaitPresented
			? presentPreparedFrameAsync
			: presentPreparedFrame;
		if (this.isStalePreparation(preparedFrame)) {
			return dispatchPresented(preparedFrame, false);
		}
		try {
			const { frame, textures } = preparedFrame;
			compositorHost.ensureInitialized({
				width: this.width,
				height: this.height,
			});
			const result = compositorHost.render(frame, textures, onSubmitted);
			if (result instanceof Promise) {
				return result.then(
					(presented) => dispatchPresented(preparedFrame, presented),
					async (error) => {
						await dispatchPresented(preparedFrame, false);
						throw error;
					},
				);
			}
			return dispatchPresented(preparedFrame, result);
		} catch (error) {
			if (options?.awaitPresented) {
				return presentPreparedFrameAsync(preparedFrame, false).then(() => {
					throw error;
				});
			}
			presentPreparedFrame(preparedFrame, false);
			throw error;
		}
	}

	private isStalePreparation(prepared: PreparedCanvasFrame): boolean {
		const epoch = this.preparedEpochs.get(prepared);
		return epoch !== undefined && epoch !== compositorHost.resourceEpoch;
	}

	beginExport(): Promise<void> {
		return compositorHost.beginExport({
			width: this.width,
			height: this.height,
		});
	}

	endExport(): void {
		compositorHost.endExport();
	}

	async renderPreparedExport(
		preparedFrame: PreparedCanvasFrame,
	): Promise<ExportFrameLease> {
		const lease = await compositorHost.renderExportFrame(
			preparedFrame.frame,
			preparedFrame.textures,
		);
		// The owned export surface resolves only once the frame reached it;
		// any failure rejects instead, so a resolved lease did present.
		// Await async presented feedback before returning so provider finalize
		// passes complete before SceneExporter retires export frames/decoders.
		await presentPreparedFrameAsync(preparedFrame, true);
		return lease;
	}

	supportsExportSurface(): boolean {
		return compositorHost.supportsExportSurface({
			width: this.width,
			height: this.height,
		});
	}

	async renderToCanvasAsync({
		node,
		time,
		targetCanvas,
	}: {
		node: RootNode;
		time: number;
		targetCanvas: HTMLCanvasElement;
	}): Promise<void> {
		const prepared = await this.prepareAsync({ node, time, exact: true });
		try {
			const independent = await compositorHost.renderIndependent(
				prepared.frame,
				prepared.textures,
			);
			if (!independent) {
				presentPreparedFrame(prepared, false);
				throw new Error("Independent frame capture is unavailable");
			}
			let source: CanvasImageSource;
			if (independent instanceof Uint8Array) {
				if (independent.byteLength !== this.width * this.height * 4)
					throw new Error(
						"Independent capture returned invalid RGBA dimensions",
					);
				this.context.putImageData(
					new ImageData(
						independent.buffer instanceof ArrayBuffer
							? new Uint8ClampedArray(
									independent.buffer,
									independent.byteOffset,
									independent.byteLength,
								)
							: new Uint8ClampedArray(independent),
						this.width,
						this.height,
					),
					0,
					0,
				);
				source = this.canvas;
			} else {
				source = independent;
			}
			const context = targetCanvas.getContext("2d");
			if (!context) throw new Error("Failed to get target canvas context");
			context.clearRect(0, 0, targetCanvas.width, targetCanvas.height);
			context.drawImage(source, 0, 0, targetCanvas.width, targetCanvas.height);
			// The captured frame is the presentation for this preparation.
			presentPreparedFrame(prepared, true);
		} finally {
			prepared.release();
		}
	}
}
