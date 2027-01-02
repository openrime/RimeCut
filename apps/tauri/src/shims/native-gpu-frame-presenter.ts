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

const STREAM_START_TIMEOUT_MS = 5_000;
const PRESENT_BACKPRESSURE_TIMEOUT_MS = 1_500;
const STREAM_START_POLL_INTERVAL_MS = 4;
const BACKPRESSURE_POLL_INTERVAL_MS = 1;
const MAX_IN_FLIGHT_BROWSER_COPIES = 4;
const MAX_STREAM_BUFFER_SIZE = 6;

function isNativePreviewPerfEnabled(): boolean {
	try {
		return (
			typeof localStorage !== "undefined" &&
			localStorage.getItem("rimecut.nativePreviewPerf") === "1"
		);
	} catch {
		return false;
	}
}

export interface NativeGpuFramePresenterOptions {
	readonly startTimeoutMs?: number;
	readonly backpressureTimeoutMs?: number;
}

interface PendingPresentation {
	stream: OpenStream;
	streamReady: Promise<void>;
	frame: FrameDescriptor;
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
	private readonly pendingCopies = new Set<Promise<void>>();
	private readonly copySlotWaiters: Array<() => void> = [];
	private readonly pendingPresentations: PendingPresentation[] = [];
	private deliveryPump: Promise<void> | null = null;
	private configuredSize: string | null = null;
	private failure: unknown = null;
	private preparing: Promise<void> | null = null;
	private submitTail: Promise<void> = Promise.resolve();
	private readonly startTimeoutMs: number;
	private readonly backpressureTimeoutMs: number;
	private perfWindowStart = 0;
	private perfFrames = 0;
	private perfPresentMs = 0;
	private perfBackpressureRetries = 0;
	private perfBackpressureMs = 0;
	private perfCopySamples = 0;
	private perfCopyToCloseMs = 0;

	constructor(
		readonly canvas: HTMLCanvasElement,
		private readonly device: GPUDevice,
		private readonly invokeCommand: typeof invoke,
		options?: NativeGpuFramePresenterOptions,
	) {
		const context = canvas.getContext("webgpu");
		if (!context)
			throw new Error("native GPU preview requires a WebGPU canvas");
		this.context = context;
		this.startTimeoutMs = options?.startTimeoutMs ?? STREAM_START_TIMEOUT_MS;
		this.backpressureTimeoutMs =
			options?.backpressureTimeoutMs ?? PRESENT_BACKPRESSURE_TIMEOUT_MS;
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
					maxBufferSize: MAX_STREAM_BUFFER_SIZE,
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
		// Serialize stream lifecycle + submission against DIRECT_RENDER_CONCURRENCY
		// so a size change or initial open cannot close a sibling in-flight submit
		// or signal D3D12 fences out of order, while browser delivery stays async.
		const run = this.submitTail.then(() =>
			this.presentSerialized(frame, onSubmitted),
		);
		this.submitTail = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	private async presentSerialized(
		frame: FrameDescriptor,
		onSubmitted?: () => void,
	): Promise<boolean> {
		if (this.disposed) return false;
		if (this.failure) throw this.failure;
		if (this.disposed) return false;
		const size = `${frame.width}x${frame.height}`;
		if (this.size !== null && this.size !== size) await this.closeStream();
		this.size = size;
		if (!this.streamReady) await this.open();
		const stream = this.stream;
		const streamReady = this.streamReady;
		if (!stream || !streamReady || this.disposed) return false;
		const sequence = ++this.sequence;
		// WebCodecs keeps decode and presentation decoupled. Allow enough budget
		// for WebView2's cold StartRequested handshake (especially on heavy 8K
		// dual-track media), while still failing over instead of stalling forever
		// if the presentation ring stops returning slots.
		const startDeadline = performance.now() + this.startTimeoutMs;
		const perfEnabled = isNativePreviewPerfEnabled();
		const presentStartMs = perfEnabled ? performance.now() : 0;
		let backpressureStartMs: number | null = null;
		let backpressureRetries = 0;
		let backpressureDeadline: number | null = null;
		while (!this.disposed && this.stream === stream) {
			const result = await this.invokeCommand<{
				ready: boolean;
				starting?: boolean;
				backpressure?: boolean;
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
				if (perfEnabled) {
					const doneMs = performance.now();
					this.recordPresenterPerf(
						doneMs - presentStartMs,
						backpressureRetries,
						backpressureStartMs !== null ? doneMs - backpressureStartMs : 0,
						doneMs,
					);
				}
				onSubmitted?.();
				this.pendingPresentations.push({ stream, streamReady, frame });
				this.startDeliveryPump();
				return true;
			}
			const now = performance.now();
			if (result.starting) {
				if (now >= startDeadline) {
					throw new Error(
						`native preview stream did not start within ${this.startTimeoutMs}ms`,
					);
				}
			} else {
				backpressureRetries++;
				if (perfEnabled && backpressureStartMs === null) {
					backpressureStartMs = now;
				}
				backpressureDeadline ??= now + this.backpressureTimeoutMs;
				if (now >= backpressureDeadline) {
					throw new Error(
						`native preview ring remained unavailable for ${this.backpressureTimeoutMs}ms`,
					);
				}
			}
			const pollIntervalMs = result.starting
				? STREAM_START_POLL_INTERVAL_MS
				: BACKPRESSURE_POLL_INTERVAL_MS;
			await new Promise<void>((resolve) => setTimeout(resolve, pollIntervalMs));
		}
		return false;
	}

	private startDeliveryPump(): void {
		if (this.deliveryPump !== null) return;
		this.deliveryPump = this.drainPresentations().finally(() => {
			this.deliveryPump = null;
			if (this.pendingPresentations.length > 0) this.startDeliveryPump();
		});
	}

	private waitForCopySlot(): Promise<void> {
		return new Promise<void>((resolve) => {
			this.copySlotWaiters.push(resolve);
		});
	}

	private notifyCopySlot(): void {
		while (this.copySlotWaiters.length > 0) {
			this.copySlotWaiters.shift()?.();
		}
	}

	private async drainPresentations(): Promise<void> {
		while (!this.disposed && this.pendingPresentations.length > 0) {
			const pending = this.pendingPresentations.shift();
			if (!pending) continue;
			if (this.stream !== pending.stream) continue;
			try {
				await pending.streamReady;
				while (
					!this.disposed &&
					this.stream === pending.stream &&
					this.pendingCopies.size >= MAX_IN_FLIGHT_BROWSER_COPIES
				) {
					await this.waitForCopySlot();
				}
				if (this.disposed || this.stream !== pending.stream) continue;
				const result = await this.reader?.read();
				if (!result || result.done)
					throw new Error("native preview stream ended");
				this.copyPresentedPicture(result.value, pending.frame, pending.stream);
			} catch (error) {
				if (this.stream === pending.stream) {
					this.failure = error;
					void this.closeStream();
				}
				return;
			}
		}
	}

	private copyPresentedPicture(
		picture: VideoFrame,
		frame: FrameDescriptor,
		stream: OpenStream,
	): void {
		let queued = false;
		try {
			if (this.disposed || this.stream !== stream) return;
			if (this.canvas.width !== frame.width) this.canvas.width = frame.width;
			if (this.canvas.height !== frame.height)
				this.canvas.height = frame.height;
			const size = `${frame.width}x${frame.height}`;
			if (this.configuredSize !== size) {
				this.context.configure({
					device: this.device,
					format: navigator.gpu.getPreferredCanvasFormat(),
					usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST,
					alphaMode: "premultiplied",
				});
				this.configuredSize = size;
			}
			const copyStartMs = isNativePreviewPerfEnabled() ? performance.now() : 0;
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
					if (copyStartMs > 0) {
						this.perfCopySamples++;
						this.perfCopyToCloseMs += performance.now() - copyStartMs;
					}
					this.pendingCopies.delete(retained);
					this.notifyCopySlot();
				});
			this.pendingCopies.add(retained);
			queued = true;
		} finally {
			if (!queued) picture.close();
		}
	}

	private recordPresenterPerf(
		presentMs: number,
		backpressureRetries: number,
		backpressureMs: number,
		nowMs: number,
	): void {
		if (this.perfWindowStart === 0) this.perfWindowStart = nowMs;
		this.perfFrames++;
		this.perfPresentMs += presentMs;
		this.perfBackpressureRetries += backpressureRetries;
		this.perfBackpressureMs += backpressureMs;
		const elapsedMs = nowMs - this.perfWindowStart;
		if (elapsedMs < 1000) return;
		const frames = Math.max(1, this.perfFrames);
		console.log("[native-preview-presenter-perf]", {
			fps: ((this.perfFrames * 1000) / elapsedMs).toFixed(1),
			frames: this.perfFrames,
			avgPresentMs: (this.perfPresentMs / frames).toFixed(2),
			backpressureRetries: this.perfBackpressureRetries,
			avgBackpressureMs: (this.perfBackpressureMs / frames).toFixed(2),
			avgCopyToCloseMs:
				this.perfCopySamples > 0
					? (this.perfCopyToCloseMs / this.perfCopySamples).toFixed(2)
					: "0.00",
		});
		this.perfWindowStart = nowMs;
		this.perfFrames = 0;
		this.perfPresentMs = 0;
		this.perfBackpressureRetries = 0;
		this.perfBackpressureMs = 0;
		this.perfCopySamples = 0;
		this.perfCopyToCloseMs = 0;
	}

	private async closeStream(): Promise<void> {
		const stream = this.stream;
		this.stream = null;
		this.notifyCopySlot();
		if (stream) {
			for (
				let index = this.pendingPresentations.length - 1;
				index >= 0;
				index--
			) {
				if (this.pendingPresentations[index]?.stream === stream)
					this.pendingPresentations.splice(index, 1);
			}
		}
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
		this.notifyCopySlot();
		await this.submitTail.catch(() => undefined);
		await this.preparing?.catch(() => undefined);
		await this.closeStream();
		this.context.unconfigure();
		this.configuredSize = null;
	}
}
