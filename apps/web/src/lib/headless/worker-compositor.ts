import type { RenderSurfaceDescriptor } from "@rimecut/api/headless";
import type {
	FrameDescriptor,
	TextureUploadDescriptor,
} from "@/services/renderer/compositor/types";
import type { WasmCompositor } from "@/services/renderer/compositor/wasm-compositor";
import { getScopeFrameCaptureId } from "@/services/scopes/scope-frame";
import { isFatalCompositorError } from "@/services/renderer/compositor/guard-bindings";

/** Owns rendering and scope pixel work in the existing Render Worker. */
export class WorkerCompositor {
	private disposed = false;
	private compositor: WasmCompositor | null = null;
	private scopePending: {
		resolve: (value: ImageBitmap | null) => void;
		reject: (error: unknown) => void;
		frame: FrameDescriptor;
		mask: number;
		gpu: boolean;
	} | null = null;
	private scopeTail: Promise<unknown> = Promise.resolve();
	private fallbackStarted = Number.NEGATIVE_INFINITY;
	private fallbackDisabled = false;
	private gpuTransportFailed = false;

	constructor(
		readonly descriptor: RenderSurfaceDescriptor,
		private readonly canvas: OffscreenCanvas,
	) {}

	async initialize(): Promise<void> {
		if (this.disposed) throw new Error("compositor-disposed");
		if (this.compositor) return;
		const [wasm, { WasmCompositor }] = await Promise.all([
			import("rimecut-wasm"),
			import("@/services/renderer/compositor/wasm-compositor"),
		]);
		await wasm.initializeGpu();
		const compositor = new WasmCompositor(wasm, this.canvas);
		try {
			compositor.ensureInitialized({
				width: this.descriptor.width,
				height: this.descriptor.height,
			});
		} catch (error) {
			try {
				await compositor.dispose();
			} catch (cleanupError) {
				throw new AggregateError(
					[error, cleanupError],
					"Worker compositor initialization rollback failed",
				);
			}
			throw error;
		}
		if (this.disposed) {
			await compositor.dispose();
			throw new Error("compositor-disposed");
		}
		this.compositor = compositor;
	}

	provider(): WasmCompositor {
		if (!this.compositor)
			throw new Error("Worker compositor is not initialized");
		return this.compositor;
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		this.scopePending?.resolve(null);
		this.scopePending = null;
		await this.releaseScopes();
		const compositor = this.compositor;
		this.compositor = null;
		await compositor?.dispose();
	}

	async render(
		frame: FrameDescriptor,
		textures: TextureUploadDescriptor[] = [],
	): Promise<boolean> {
		if (this.disposed) {
			textures.splice(0);
			throw new Error("compositor-disposed");
		}
		await this.initialize();
		try {
			const presented =
				(await this.provider().render(frame, textures)) === true;
			const pending = this.scopePending;
			this.scopePending = null;
			if (pending) {
				if (!presented) pending.resolve(null);
				else {
					const tail = this.finishScope(pending).then(
						pending.resolve,
						pending.reject,
					);
					this.scopeTail = tail;
				}
			}
			return presented;
		} catch (error) {
			this.scopePending?.reject(error);
			this.scopePending = null;
			throw error;
		}
	}

	async captureLastFrameBitmap(
		width: number,
		height: number,
	): Promise<ImageBitmap | null> {
		if (this.disposed) return null;
		await this.initialize();
		return this.provider().captureLastFrameBitmap(width, height);
	}

	/** Called synchronously before render; the GPU source is consumed by that render. */
	captureScopes(
		frame: FrameDescriptor,
		mask: number,
	): Promise<ImageBitmap | null> {
		if (this.disposed || !this.compositor || this.scopePending)
			return Promise.resolve(null);
		let gpu = false;
		if (!this.gpuTransportFailed) {
			try {
				gpu = this.compositor.armGpuScopes(
					mask,
					getScopeFrameCaptureId(frame) ?? "",
				);
			} catch (error) {
				if (isFatalCompositorError(error)) throw error;
				this.failGpuTransport(error);
			}
		}
		if (
			!gpu &&
			(this.fallbackDisabled || performance.now() - this.fallbackStarted < 200)
		)
			return Promise.resolve(null);
		const result = Promise.withResolvers<ImageBitmap | null>();
		this.scopePending = { ...result, frame, mask, gpu };
		return result.promise;
	}

	private async finishScope(
		pending: NonNullable<WorkerCompositor["scopePending"]>,
	): Promise<ImageBitmap | null> {
		const compositor = this.provider();
		if (pending.gpu) {
			try {
				const canvas = await compositor.captureGpuScopeSurface();
				return canvas ? await createImageBitmap(canvas) : null;
			} catch (error) {
				if (!isFatalCompositorError(error)) this.failGpuTransport(error);
				throw error;
			}
		}
		this.fallbackStarted = performance.now();
		const captureId = getScopeFrameCaptureId(pending.frame);
		const rgba = captureId
			? await compositor.downsampleOutputTapRgba(captureId, 160, 160)
			: await compositor.downsampleLastFrameRgba(160, 160);
		if (!rgba || this.disposed) return null;
		const { analyzeScope } = await import("rimecut-wasm");
		const canvas = new OffscreenCanvas(960, 320);
		const context = canvas.getContext("2d");
		if (!context) return null;
		const started = performance.now();
		const kinds = ["rgb-parade", "rgb-overlay", "vectorscope"];
		for (let index = 0; index < kinds.length; index++) {
			if (!(pending.mask & (1 << index))) continue;
			const bytes = analyzeScope(rgba, 160, 160, kinds[index], 320, 320);
			context.putImageData(
				new ImageData(new Uint8ClampedArray(bytes), 320, 320),
				index * 320,
				0,
			);
		}
		if (performance.now() - started > 12) {
			this.fallbackDisabled = true;
			console.warn(
				"[scopes] CPU fallback exceeded Render Worker budget; subsequent scope work suspended",
			);
		}
		return createImageBitmap(canvas);
	}

	private failGpuTransport(error: unknown): void {
		this.gpuTransportFailed = true;
		this.compositor?.releaseGpuScopes();
		console.warn(
			"[scopes] GPU scope transport unavailable; using bounded Worker CPU fallback",
			error,
		);
	}

	async releaseScopes(): Promise<void> {
		this.scopePending?.resolve(null);
		this.scopePending = null;
		await this.scopeTail;
		this.compositor?.releaseGpuScopes();
		this.compositor?.releaseReadbackTap();
	}
}
