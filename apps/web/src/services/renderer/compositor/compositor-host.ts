import type {
	CompositorService,
	FrameReadback,
	ProgramPassSubmission,
} from "@rimecut/api";
import type { PanoramaRuntimeInitContext } from "@rimecut/panorama-contract";
import { wasmCompositor } from "@/services/renderer/compositor/wasm-compositor";
import {
	type PreviewTransportLimits,
	UNBOUNDED_PREVIEW_TRANSPORT_LIMITS,
} from "./render-scaling-policy";
import type { FrameDescriptor, TextureUploadDescriptor } from "./types";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";

export type ExportFrameLease = {
	canvas: OffscreenCanvas;
	release(): void;
};

export interface RunProgramPassesOptions {
	/**
	 * Queue zero-readback, non-native-interop submissions onto the native
	 * preview compositor so they execute inside the next `gpu_preview_stream_present`
	 * command encoder instead of an isolated IPC + queue submit.
	 */
	readonly deferToNextPresent?: boolean;
	/**
	 * Optional predicate consulted right before a deferred submission is
	 * consumed so unconsumed lookahead prefetches cancelled by pause/seek can
	 * be dropped without running wasted GPU passes.
	 */
	readonly shouldDiscard?: () => boolean;
	/**
	 * Optional rollback callback invoked when a deferred submission fails to
	 * execute on the GPU (for example, fused `gpu_preview_stream_present`
	 * rejects with `frame-preparation-failed` or a prior batch flush fails),
	 * allowing callers to invalidate affected provider sessions and queued work
	 * so subsequent retries rebuild from fresh GPU state.
	 */
	readonly onDeferredExecutionFailed?: (error: unknown) => void | Promise<void>;
}

export interface RendererCompositor {
	readonly nativeGpu?: boolean;
	getPreviewTransportLimits?(): PreviewTransportLimits;
	supportsStorageBuffers?(): boolean;
	getProgramWebGpuInterop?: PanoramaRuntimeInitContext["getProgramWebGpuInterop"];
	ensureInitialized(size: {
		width: number;
		height: number;
	}): void | Promise<void>;
	/**
	 * Publish (or repair) the host GPU session and confirm it is still alive.
	 * Main-thread preview work decodes straight into that session, so callers
	 * await this before routing a switch onto the main-thread surface.
	 */
	ensureGpuReady?(): Promise<void>;
	releaseSessionResources?(): Promise<void>;
	getCanvas(): HTMLCanvasElement;
	getSurfaceCanvas(): HTMLCanvasElement | OffscreenCanvas;
	syncTextures(
		textures: TextureUploadDescriptor[],
		releaseMissing?: boolean,
	): void;
	render(
		frame: FrameDescriptor,
		textures?: TextureUploadDescriptor[] | null,
		onSubmitted?: () => void,
	): boolean | Promise<boolean>;
	invalidateFrameCache(): void;
	renderLastFrame(): boolean | Promise<boolean>;
	beginExport?(size: { width: number; height: number }): Promise<void>;
	endExport?(): void;
	supportsExportSurface?(size: { width: number; height: number }): boolean;
	renderExportFrame?(
		frame: FrameDescriptor,
		textures: TextureUploadDescriptor[],
	): Promise<ExportFrameLease>;
	renderIndependent?(
		frame: FrameDescriptor,
		textures: TextureUploadDescriptor[],
	): Promise<Uint8Array | CanvasImageSource | null>;
	renderIndependentBitmap?(
		frame: FrameDescriptor,
		textures: TextureUploadDescriptor[],
		options: { namespace: string; width: number; height: number },
	): Promise<CanvasImageSource | null>;
	captureLastFrameBitmap?(
		width: number,
		height: number,
	): Promise<CanvasImageSource | null>;
	releaseIndependentNamespace?(namespace: string): void;
	/** Release the named GPU resources a provider owns ("" clears all). */
	resetProgramResources?(namespace?: string): void | Promise<void>;
	/**
	 * Release one exact program-resource namespace without touching the frame
	 * chain. Surface disposal uses it to free provider state scoped to that
	 * surface; unlike `resetProgramResources` it must not invalidate the shared
	 * preview frame cache.
	 */
	releaseProgramResources?(namespace: string): void | Promise<void>;
	/** Run provider passes in an offscreen submission and return readbacks. */
	runProgramPasses?(
		submission: ProgramPassSubmission,
		textures?: readonly unknown[],
		options?: RunProgramPassesOptions,
	): Promise<readonly FrameReadback[]>;
	downsampleLastFrameRgba?(
		width: number,
		height: number,
	): Uint8Array | null | Promise<Uint8Array | null>;
	downsampleOutputTapRgba?(
		captureId: string,
		width: number,
		height: number,
	): Uint8Array | null | Promise<Uint8Array | null>;
	releaseReadbackTap?(): void;
	renderForExport?(
		frame: FrameDescriptor,
		timestampSecs: number,
	): Promise<void>;
	getLastRenderedFrame?(): FrameDescriptor | null;
	/**
	 * Notify when `getCanvas()` starts returning a different element. A host
	 * compositor that retires its presentation canvas (the native compositor
	 * hands frames to its WASM fallback when the GPU host rejects a
	 * submission) must announce it: callers append `getCanvas()` to the DOM
	 * once, and without the swap signal they keep presenting into the retired
	 * element while the visible preview freezes.
	 */
	subscribeOutputCanvas?(listener: () => void): () => void;
	invalidateAndWait?(): Promise<void>;
	isLogicalBlockingActive?(): boolean;
	isLogicalQueueFull?(): boolean;
	debugQueueSnapshot?(): unknown;
	waitForLogicalIdle?(): Promise<void>;
}

class CompositorHost implements RendererCompositor {
	private provider: RendererCompositor = wasmCompositor;
	/** Listeners survive provider swaps: the preview subscribes before the
	 * codec backend installs the host compositor that will actually present. */
	private readonly outputCanvasListeners = new Set<() => void>();
	private outputCanvasUnsubscribe: (() => void) | null = null;
	private sessionEpoch = 0;
	private releasingSession: Promise<void> | null = null;

	get resourceEpoch(): number {
		return this.sessionEpoch;
	}

	get nativeGpu(): boolean {
		return this.provider.nativeGpu === true;
	}

	getPreviewTransportLimits(): PreviewTransportLimits {
		return (
			this.provider.getPreviewTransportLimits?.() ??
			UNBOUNDED_PREVIEW_TRANSPORT_LIMITS
		);
	}

	supportsStorageBuffers(): boolean {
		return this.provider.supportsStorageBuffers?.() === true;
	}

	getProgramWebGpuInterop() {
		const interop = this.provider.getProgramWebGpuInterop?.();
		if (!interop) return;
		return {
			device: interop.device,
			buffer: (namespace: string, id: string, surfaceId?: string | null) =>
				interop.buffer(surfaceId ? `${surfaceId}${namespace}` : namespace, id),
		};
	}

	install(provider: CompositorService): void {
		const next = provider as unknown as RendererCompositor;
		if (next === this.provider) return;
		this.provider = next;
		this.bindOutputCanvasListeners();
	}

	/** Restore the public baseline. A no-op when it is already installed, so a
	 * provider rebuild cannot release a live GPU session. */
	reset(): void {
		if (this.provider === wasmCompositor) return;
		this.provider = wasmCompositor;
		this.bindOutputCanvasListeners();
	}

	/** Installed provider instance; callers compare identity before a swap. */
	get installed(): CompositorService {
		return this.provider as unknown as CompositorService;
	}

	ensureInitialized(size: {
		width: number;
		height: number;
	}): void | Promise<void> {
		if (this.releasingSession) {
			return this.releasingSession.then(() =>
				this.provider.ensureInitialized(size),
			);
		}
		return this.provider.ensureInitialized(size);
	}

	async ensureGpuReady(): Promise<void> {
		await this.provider.ensureGpuReady?.();
	}

	releaseSessionResources(expectedOwner?: CompositorService): Promise<void> {
		if (expectedOwner && expectedOwner !== this.provider)
			return Promise.resolve();
		if (this.releasingSession) return this.releasingSession;
		const owner = this.provider;
		this.sessionEpoch++;
		const releasing = (async () => {
			// Cancel provider work against this owner before its buffers die.
			for (const surfaceId of [...this.surfaceScopes]) {
				await injectionDispatcher.dispatchAsync("render.surfaceDispose", {
					surfaceId,
				});
			}
			await owner.invalidateAndWait?.();
			await owner.releaseSessionResources?.();
		})();
		this.releasingSession = releasing;
		void releasing
			.finally(() => {
				if (this.releasingSession === releasing) this.releasingSession = null;
			})
			.catch(() => {});
		return releasing;
	}

	getCanvas(): HTMLCanvasElement {
		return this.provider.getCanvas();
	}

	subscribeOutputCanvas(listener: () => void): () => void {
		this.outputCanvasListeners.add(listener);
		if (this.outputCanvasListeners.size === 1) this.bindOutputCanvasListeners();
		return () => {
			this.outputCanvasListeners.delete(listener);
			if (this.outputCanvasListeners.size === 0) {
				this.outputCanvasUnsubscribe?.();
				this.outputCanvasUnsubscribe = null;
			}
		};
	}

	private bindOutputCanvasListeners(): void {
		this.outputCanvasUnsubscribe?.();
		this.outputCanvasUnsubscribe = null;
		if (this.outputCanvasListeners.size === 0) return;
		this.outputCanvasUnsubscribe =
			this.provider.subscribeOutputCanvas?.(() => {
				for (const listener of [...this.outputCanvasListeners]) {
					listener();
				}
			}) ?? null;
	}

	getSurfaceCanvas(): HTMLCanvasElement | OffscreenCanvas {
		return this.provider.getSurfaceCanvas?.() ?? this.provider.getCanvas();
	}

	syncTextures(
		textures: TextureUploadDescriptor[],
		releaseMissing = true,
	): void {
		this.provider.syncTextures(textures, releaseMissing);
	}

	render(
		frame: FrameDescriptor,
		textures: TextureUploadDescriptor[] | null = null,
		onSubmitted?: () => void,
	): boolean | Promise<boolean> {
		return this.provider.render(frame, textures, onSubmitted);
	}

	invalidateFrameCache(): void {
		this.provider.invalidateFrameCache();
	}

	async invalidateAndWait(): Promise<void> {
		if (this.provider.invalidateAndWait) {
			await this.provider.invalidateAndWait();
			return;
		}
		this.provider.invalidateFrameCache();
	}

	isLogicalBlockingActive(): boolean {
		return (
			this.provider.isLogicalBlockingActive?.() ??
			this.provider.isLogicalQueueFull?.() ??
			false
		);
	}

	isLogicalQueueFull(): boolean {
		return this.provider.isLogicalQueueFull?.() ?? false;
	}

	debugQueueSnapshot(): unknown {
		return this.provider.debugQueueSnapshot?.() ?? null;
	}

	waitForLogicalIdle(): Promise<void> {
		return this.provider.waitForLogicalIdle?.() ?? Promise.resolve();
	}

	renderLastFrame(): boolean | Promise<boolean> {
		return this.provider.renderLastFrame();
	}

	async beginExport(size: { width: number; height: number }): Promise<void> {
		if (!this.provider.beginExport) return;
		await this.provider.beginExport(size);
	}

	endExport(): void {
		this.provider.endExport?.();
	}

	async renderExportFrame(
		frame: FrameDescriptor,
		textures: TextureUploadDescriptor[],
	): Promise<ExportFrameLease> {
		if (!this.provider.renderExportFrame) {
			throw new Error("The active compositor does not support export frames");
		}
		return this.provider.renderExportFrame(frame, textures);
	}

	supportsExportSurface(size: { width: number; height: number }): boolean {
		return this.provider.supportsExportSurface?.(size) ?? false;
	}

	/**
	 * Surfaces prefix provider pass namespaces with their own scope. A provider
	 * resetting the namespace it declared must clear every surface's copy, the
	 * same state it cleared when one namespace was shared.
	 */
	private readonly surfaceScopes = new Set<string>();

	registerSurfaceScope(scope: string): void {
		if (scope) this.surfaceScopes.add(scope);
	}

	unregisterSurfaceScope(scope: string): void {
		this.surfaceScopes.delete(scope);
	}

	async resetProgramResources(
		namespace?: string,
		surfaceId?: string | null,
	): Promise<void> {
		// A surface-scoped reset frees exactly that surface's copy and leaves
		// sibling surfaces of the same occurrence untouched. It uses the exact
		// owner string, so no prefix fan-out is involved.
		if (surfaceId && namespace) {
			await this.provider.resetProgramResources?.(`${surfaceId}${namespace}`);
			return;
		}
		await this.provider.resetProgramResources?.(namespace);
		// An empty reset already clears every namespace on the host.
		if (!namespace) return;
		for (const scope of this.surfaceScopes) {
			await this.provider.resetProgramResources?.(`${scope}${namespace}`);
		}
	}

	/**
	 * Free one provider namespace as this surface owns it, without invalidating
	 * the shared preview frame cache. Used when a surface is disposed: its
	 * scoped program resources must not outlive it, and sibling surfaces' copies
	 * must stay intact.
	 */
	async releaseSurfaceProgramResources(
		scope: string,
		namespace: string,
	): Promise<void> {
		await this.provider.releaseProgramResources?.(`${scope}${namespace}`);
	}

	async runProgramPasses(
		submission: ProgramPassSubmission,
		textures?: readonly unknown[],
		options?: RunProgramPassesOptions,
	): Promise<readonly FrameReadback[]> {
		if (!this.provider.runProgramPasses) {
			throw new Error(
				"The active compositor cannot submit provider program passes",
			);
		}
		return this.provider.runProgramPasses(submission, textures, options);
	}

	async downsampleLastFrameRgba(
		width: number,
		height: number,
	): Promise<Uint8Array | null> {
		const result = this.provider.downsampleLastFrameRgba?.(width, height);
		if (!result) return null;
		return await result;
	}

	async downsampleOutputTapRgba(
		captureId: string,
		width: number,
		height: number,
	): Promise<Uint8Array | null> {
		const result = this.provider.downsampleOutputTapRgba?.(
			captureId,
			width,
			height,
		);
		if (!result) return null;
		return await result;
	}

	releaseReadbackTap(): void {
		this.provider.releaseReadbackTap?.();
	}

	async captureLastFrameBitmap(
		width: number,
		height: number,
	): Promise<CanvasImageSource | null> {
		return (
			(await this.provider.captureLastFrameBitmap?.(width, height)) ?? null
		);
	}

	async renderIndependentBitmap(
		frame: FrameDescriptor,
		textures: TextureUploadDescriptor[],
		options: { namespace: string; width: number; height: number },
	): Promise<CanvasImageSource | null> {
		return (
			(await this.provider.renderIndependentBitmap?.(
				frame,
				textures,
				options,
			)) ?? null
		);
	}
	async renderIndependent(
		frame: FrameDescriptor,
		textures: TextureUploadDescriptor[],
	): Promise<CanvasImageSource | null> {
		if (!this.provider.renderIndependent) return null;
		const result = await this.provider.renderIndependent(frame, textures);
		if (!(result instanceof Uint8Array)) return result;
		const canvas = new OffscreenCanvas(frame.width, frame.height);
		const context = canvas.getContext("2d");
		if (!context) return null;
		const rgba =
			result.buffer instanceof ArrayBuffer
				? new Uint8ClampedArray(
						result.buffer,
						result.byteOffset,
						result.byteLength,
					)
				: new Uint8ClampedArray(result);
		context.putImageData(new ImageData(rgba, frame.width, frame.height), 0, 0);
		return canvas;
	}

	async renderForExport(
		frame: FrameDescriptor,
		timestampSecs: number,
	): Promise<void> {
		if (!this.provider.renderForExport) {
			throw new Error("The active compositor does not support native export");
		}
		await this.provider.renderForExport(frame, timestampSecs);
	}

	getLastRenderedFrame(): FrameDescriptor | null {
		return this.provider.getLastRenderedFrame?.() ?? null;
	}
	releaseIndependentNamespace(namespace: string): void {
		this.provider.releaseIndependentNamespace?.(namespace);
	}
}

export const compositorHost = new CompositorHost();
