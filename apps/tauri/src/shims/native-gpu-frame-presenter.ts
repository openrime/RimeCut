import type { invoke } from "@tauri-apps/api/core";
import type { FrameDescriptor } from "@/services/renderer/compositor/types";

interface TextureStreamWebview {
	getTextureStream(id: string): Promise<MediaStream>;
}

interface TrackProcessorConstructor {
	new (options: {
		track: MediaStreamTrack;
		maxBufferSize?: number;
	}): {
		readable: ReadableStream<VideoFrame>;
	};
}

interface OpenStream {
	streamId: string;
	epoch: number;
}

/** Adapts host GPU output to the existing canvas with one render-boundary copy.
 * No frame pixels are returned by a native command. Stream slots are returned
 * only after their VideoFrame consumer closes them.
 */
export class NativeGpuFramePresenter {
	get browserReady(): boolean {
		return this.reader !== null;
	}
	private reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
	private track: MediaStreamTrack | null = null;
	private disposed = false;
	private sequence = 0;
	private size: string | null = null;
	private stream: OpenStream | null = null;
	private streamReady: Promise<void> | null = null;
	private readonly context: GPUCanvasContext;
	private admission: Promise<void> = Promise.resolve();
	private readonly pendingCopies = new Set<Promise<void>>();
	private configuredSize: string | null = null;
	private failure: unknown = null;
	private preparing: Promise<void> | null = null;

	constructor(
		readonly canvas: HTMLCanvasElement,
		private readonly device: GPUDevice,
		private readonly invokeCommand: typeof invoke,
	) {
		const context = canvas.getContext("webgpu");
		if (!context)
			throw new Error("native GPU preview requires a WebGPU canvas");
		this.context = context;
	}

	static supported(): boolean {
		return (
			typeof navigator !== "undefined" &&
			!!navigator.gpu &&
			!!NativeGpuFramePresenter.webview() &&
			typeof Reflect.get(globalThis, "MediaStreamTrackProcessor") === "function"
		);
	}

	private static webview(): TextureStreamWebview | null {
		const chrome = Reflect.get(globalThis, "chrome");
		const webview: unknown = chrome && Reflect.get(chrome, "webview");
		return webview &&
			typeof Reflect.get(webview, "getTextureStream") === "function"
			? (webview as TextureStreamWebview)
			: null;
	}

	/** Probe native creation before a provider pair becomes active. Browser
	 * track startup waits for the first real frame, so no dummy image is sent.
	 */
	async prepare(): Promise<void> {
		if (this.stream) return;
		this.preparing ??= this.prepareNativeStream().finally(() => {
			this.preparing = null;
		});
		await this.preparing;
	}

	private async prepareNativeStream(): Promise<void> {
		const stream = await this.invokeCommand<OpenStream>(
			"gpu_preview_stream_open",
		);
		if (this.disposed) {
			await this.invokeCommand("gpu_preview_stream_close", {
				streamId: stream.streamId,
			});
			throw new Error("native GPU presenter disposed during open");
		}
		this.stream = stream;
		this.sequence = 0;
	}

	private async open(): Promise<void> {
		const webview = NativeGpuFramePresenter.webview();
		if (!webview) throw new Error("WebView GPU texture streaming unavailable");
		await this.prepare();
		const stream = this.stream;
		if (!stream || this.disposed) return;
		this.streamReady = webview
			.getTextureStream(stream.streamId)
			.then(async (media) => {
				const track = media.getVideoTracks()[0];
				if (!track) throw new Error("native preview stream has no video track");
				if (this.disposed || this.stream !== stream) {
					for (const item of media.getTracks()) item.stop();
					return;
				}
				this.track = track;
				const Processor = Reflect.get(
					globalThis,
					"MediaStreamTrackProcessor",
				) as TrackProcessorConstructor;
				this.reader = new Processor({
					track,
					maxBufferSize: 3,
				}).readable.getReader();
			});
		// Starting a stream resolves only after its first native frame. Observe
		// rejection now, but submit that frame before awaiting streamReady.
		void this.streamReady.catch(() => undefined);
	}

	async present(
		frame: FrameDescriptor,
		onSubmitted?: () => void,
	): Promise<boolean> {
		if (this.disposed) return false;
		if (this.failure) throw this.failure;
		// Serialize only native admission. Browser delivery and GPU completion
		// overlap in three fixed slots, without allocating a second scheduler.
		const previous = this.admission;
		let admitNext: (() => void) | undefined;
		this.admission = new Promise<void>((resolve) => {
			admitNext = resolve;
		});
		await previous;
		let stream: OpenStream | null = null;
		let streamReady: Promise<void> | null = null;
		try {
			if (this.disposed) return false;
			while (this.pendingCopies.size >= 3)
				await Promise.race(this.pendingCopies);
			const size = `${frame.width}x${frame.height}`;
			if (this.size !== null && this.size !== size) await this.closeStream();
			this.size = size;
			if (!this.streamReady) await this.open();
			stream = this.stream;
			streamReady = this.streamReady;
			if (!stream || this.disposed) return false;
			const sequence = ++this.sequence;
			const deadline = performance.now() + 5000;
			let submitted = false;
			while (!this.disposed && this.stream === stream) {
				const result = await this.invokeCommand<{
					ready: boolean;
					sequence?: number;
					epoch?: number;
				}>("gpu_preview_stream_present", {
					streamId: stream.streamId,
					frame,
					sequence,
				});
				if (result.ready) {
					if (result.sequence !== sequence || result.epoch !== stream.epoch)
						throw new Error("native preview submission identity mismatch");
					submitted = true;
					onSubmitted?.();
					break;
				}
				if (performance.now() >= deadline)
					throw new Error("native preview ring remained unavailable");
				await new Promise<void>((resolve) => setTimeout(resolve, 1));
			}
			if (!submitted) return false;
		} finally {
			admitNext?.();
		}
		if (!stream) return false;
		let timeout: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				(async () => {
					await streamReady;
					if (this.disposed || this.stream !== stream) return;
					const result = await this.reader?.read();
					if (!result || result.done)
						throw new Error("native preview stream ended");
					const picture = result.value;
					let queued = false;
					try {
						if (this.disposed || this.stream !== stream) return;
						if (this.canvas.width !== frame.width)
							this.canvas.width = frame.width;
						if (this.canvas.height !== frame.height)
							this.canvas.height = frame.height;
						const size = `${frame.width}x${frame.height}`;
						if (this.configuredSize !== size)
							this.context.configure({
								device: this.device,
								format: navigator.gpu.getPreferredCanvasFormat(),
								usage:
									GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST,
								alphaMode: "premultiplied",
							});
						this.configuredSize = size;
						this.device.queue.copyExternalImageToTexture(
							{ source: picture },
							{ texture: this.context.getCurrentTexture() },
							{ width: frame.width, height: frame.height },
						);
						const completion = this.device.queue.onSubmittedWorkDone();
						let retained: Promise<void>;
						retained = completion
							.catch((error) => {
								this.failure = error;
							})
							.finally(() => {
								picture.close();
								this.pendingCopies.delete(retained);
							});
						this.pendingCopies.add(retained);
						queued = true;
					} finally {
						if (!queued) picture.close();
					}
				})(),
				new Promise<never>((_, reject) => {
					timeout = setTimeout(
						() => reject(new Error("native GPU frame delivery timed out")),
						5000,
					);
				}),
			]);
			return !this.disposed && this.stream === stream;
		} catch (error) {
			if (this.stream === stream) await this.closeStream();
			throw error;
		} finally {
			if (timeout !== undefined) clearTimeout(timeout);
		}
	}

	private async closeStream(): Promise<void> {
		const stream = this.stream;
		this.stream = null;
		this.track?.stop();
		this.track = null;
		const reader = this.reader;
		this.reader = null;
		await reader?.cancel().catch(() => undefined);
		this.streamReady = null;
		await Promise.allSettled(this.pendingCopies);
		if (stream)
			await this.invokeCommand("gpu_preview_stream_close", {
				streamId: stream.streamId,
			});
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		await this.preparing?.catch(() => undefined);
		await this.closeStream();
		this.context.unconfigure();
		this.configuredSize = null;
	}
}
