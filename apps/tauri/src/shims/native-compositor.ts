declare const __TAURI_PLATFORM__: string;
import { invoke } from "@tauri-apps/api/core";
import type {
	CodecVideoCacheService,
	FrameReadback,
	ProgramPassSubmission,
	ShaderRegistration,
} from "@rimecut/api";
import { RenderFailure } from "@rimecut/api/shared";
import { getCurrentPlatform } from "@/lib/plugins/platform";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { LatestBoundedQueue } from "@/services/renderer/latest-bounded-queue";
import {
	createRgbaFramePresenter,
	type RgbaFramePresenter,
} from "@/services/renderer/rgba-frame-presenter";
import type {
	FrameDescriptor,
	LayerDescriptor,
	QuadTransformDescriptor,
	TextureUploadDescriptor,
} from "@/services/renderer/compositor/types";
import type { EffectPass } from "@/lib/effects/types";
import { collectFramePassShaders } from "@/services/renderer/compositor/frame-shaders";
import { namespaceIndependentFrame } from "@/services/renderer/compositor/independent-frame";
import { WasmCompositor } from "../../../web/src/services/renderer/compositor/wasm-compositor";
import { invokeNative } from "../tauri/native-plugin";
import { compositionSampler } from "@/lib/status-bar/raf-sampler";
import { decodeFrameReadbacks } from "./native-readback-transport";
import { decodeNativeTextureSnapshot } from "./native-compositor-diagnostics";
import { NativeGpuFramePresenter } from "./native-gpu-frame-presenter";

const MAX_RENDER_DIMENSION = 2048;
const MAX_GPU_PREVIEW_DIMENSION = 4096;

const ANDROID_PREVIEW_MAX_DIMENSION = 512;
const IS_ANDROID =
	typeof __TAURI_PLATFORM__ !== "undefined" && __TAURI_PLATFORM__ === "android";
let extractCanvas: HTMLCanvasElement | null = null;
let extractCtx: CanvasRenderingContext2D | null = null;

function extractRgba(
	source: CanvasImageSource,
	w: number,
	h: number,
): Uint8Array {
	if (!extractCanvas) {
		extractCanvas = document.createElement("canvas");
		const context = extractCanvas.getContext("2d", {
			willReadFrequently: true,
		});
		if (!context) {
			throw new Error("Unable to create a 2D canvas context");
		}
		extractCtx = context;
	}
	const context = extractCtx;
	if (!context) {
		throw new Error("Unable to create a 2D canvas context");
	}
	if (extractCanvas.width !== w || extractCanvas.height !== h) {
		extractCanvas.width = w;
		extractCanvas.height = h;
	}
	context.clearRect(0, 0, w, h);
	context.drawImage(source, 0, 0, w, h);
	return new Uint8Array(context.getImageData(0, 0, w, h).data.buffer);
}

function cappedSize(
	w: number,
	h: number,
	maxDimension = IS_ANDROID
		? ANDROID_PREVIEW_MAX_DIMENSION
		: MAX_RENDER_DIMENSION,
): { width: number; height: number; scale: number } {
	const maxDim = Math.max(w, h);
	if (maxDim <= maxDimension) return { width: w, height: h, scale: 1 };
	const scale = maxDimension / maxDim;
	return {
		width: Math.round(w * scale),
		height: Math.round(h * scale),
		scale,
	};
}

function scaleTransform(
	transform: QuadTransformDescriptor,
	scaleX: number,
	scaleY: number = scaleX,
): QuadTransformDescriptor {
	return {
		...transform,
		centerX: transform.centerX * scaleX,
		centerY: transform.centerY * scaleY,
		width: transform.width * scaleX,
		height: transform.height * scaleY,
	};
}

// Android's WebView binary bridge benefits from bounded overlap; other native
// WebViews keep the serial contract because their transport cost is much lower.
const DIRECT_RENDER_CONCURRENCY = IS_ANDROID
	? 4
	: getCurrentPlatform() === "windows"
		? 3
		: 1;

function assetUrlToPath(url: string): string | null {
	if (!url.startsWith("asset://")) return null;
	const stripped = url
		.replace(/^asset:\/\/localhost/, "")
		.replace(/^asset:\/\//, "");
	return decodeURIComponent(stripped);
}

type NativeTextureState = {
	textureId: string;
	sourceTimestampSeconds?: number;
	width: number;
	height: number;
};

function passRequiresUniqueSubmission(pass: EffectPass): boolean {
	return (
		pass.readback !== undefined ||
		pass.op === "readback" ||
		(pass.resources !== undefined && pass.resources.length > 0) ||
		pass.captureId !== undefined
	);
}

function layerHasShaderPasses(layer: LayerDescriptor): boolean {
	return (
		(layer.preTransformPasses?.length ?? 0) > 0 ||
		layer.effectPassGroups.some((group) => group.length > 0) ||
		(layer.globe ? layerHasShaderPasses(layer.globe.source) : false)
	);
}

function layerRequiresUniqueSubmission(layer: LayerDescriptor): boolean {
	return (
		(layer.preTransformPasses?.some(passRequiresUniqueSubmission) ?? false) ||
		layer.effectPassGroups.some((group) =>
			group.some(passRequiresUniqueSubmission),
		) ||
		(layer.globe ? layerRequiresUniqueSubmission(layer.globe.source) : false)
	);
}

function frameHasShaderPasses(frame: FrameDescriptor): boolean {
	return frame.items.some((item) => {
		if (item.type === "sceneEffect") return true;
		if (item.type === "layer") return layerHasShaderPasses(item);
		return (
			layerHasShaderPasses(item.layerA) || layerHasShaderPasses(item.layerB)
		);
	});
}

function frameRequiresUniqueSubmission(frame: FrameDescriptor): boolean {
	return frame.items.some((item) => {
		if (item.type === "sceneEffect") {
			return item.effectPassGroups.some((group) =>
				group.some(passRequiresUniqueSubmission),
			);
		}
		if (item.type === "layer") return layerRequiresUniqueSubmission(item);
		return (
			layerRequiresUniqueSubmission(item.layerA) ||
			layerRequiresUniqueSubmission(item.layerB)
		);
	});
}

type QueuedFrame = {
	frame: FrameDescriptor;
	textures: TextureUploadDescriptor[] | null;
	texturesChanged: boolean;
	presentKey: string | null;
	onSubmitted?: () => void;
};

export class NativeCompositor {
	/** Host compositor identity for providers; shaders/passes are identical to Web. */
	readonly nativeGpu = true;
	private readonly fallback: WasmCompositor;
	private readonly invokeCommand: typeof invoke;
	private readonly hasPendingNativeFrames: () => boolean;
	private canvas: HTMLCanvasElement | null = null;
	private presenter: RgbaFramePresenter | null = null;
	private gpuPresenter: NativeGpuFramePresenter | null = null;
	private readonly gpuPresentation: boolean;
	private readonly onPreviewFailure: (error: unknown) => Promise<void>;
	private previewFailureReported = false;
	private gpuReady = false;
	private fallbackActive = false;
	private initPromise: Promise<void> | null = null;
	private readonly programShaders = new Map<string, ShaderRegistration>();
	private readonly programShaderRegistrations = new Map<
		string,
		Promise<void>
	>();
	private readonly registeredShaderIds = new Set<string>();
	private readonly shaderRegistrations = new Map<string, Promise<void>>();
	private readonly skippedStorageShaderIds = new Set<string>();
	private supportsStorageBuffers: boolean | null = null;
	private requestedSize: { width: number; height: number } | null = null;
	/**
	 * Set once the host published a session this side has verified. Main-thread
	 * portable-frame uploads ask for the session on every texture; re-probing
	 * the host each time would put an IPC round trip in front of every upload.
	 */
	private gpuSessionVerified = false;
	private pendingTextures = new Map<
		string,
		{
			rgba: Uint8Array;
			width: number;
			height: number;
			contentHash?: string;
			renderContentHash?: string;
			renderPositionX?: number;
			renderPositionY?: number;
			/** Decoded sample this upload came from; identity is the content key
			 * when the descriptor carries no immutable `contentHash`. */
			source?: unknown;
		}
	>();
	private pendingLut3dAssets = new Map<
		string,
		{ data: Uint8Array; contentHash: string }
	>();
	private pendingImageLoads = new Map<string, string>();
	private uploadedIds = new Set<string>();
	private uploadedContentHashes = new Map<
		string,
		{
			hash: string;
			width: number;
			height: number;
			renderContentHash?: string;
			renderPositionX?: number;
			renderPositionY?: number;
		}
	>();
	private retainedIds = new Set<string>();
	private nativeTextureIds = new Map<string, string>();
	private nativeTextureStates = new Map<string, NativeTextureState>();
	private readonly sourceIdentityIds = new WeakMap<object, number>();
	private nextSourceIdentityId = 1;
	/**
	 * Dimensions this compositor actually published for each texture id.
	 * Bitmap uploads are capped (`cappedSize`), so the declared descriptor
	 * geometry can be larger than the GPU texture; provider program passes must
	 * declare what the pass really runs against.
	 */
	private uploadedSizes = new Map<string, { width: number; height: number }>();
	/** Last sample object uploaded per id, for dynamic sources without a hash. */
	private uploadedSources = new Map<
		string,
		{ source: unknown; width: number; height: number }
	>();
	private readonly outputCanvasListeners = new Set<() => void>();
	private positionOffsets = new Map<string, { dx: number; dy: number }>();
	private independentRenderId = 0;
	private exportActive = false;
	private exportPending = false;
	private previewSuspendedForExport = false;
	private lastSubmittedFrame: FrameDescriptor | null = null;
	/**
	 * In-flight GPU work this side submitted. A session release awaits these
	 * before asking the host to drop textures, so a late submission cannot
	 * repopulate a released store.
	 */
	private readonly inFlightOps = new Set<Promise<unknown>>();
	private previewSessionDraining = false;
	private previewDrainPromise: Promise<void> | null = null;
	private releasingPromise: Promise<void> | null = null;
	private readonly directQueue = new LatestBoundedQueue<QueuedFrame>(
		(queued, isCurrent) => this.renderQueuedDirect(queued, isCurrent),
		{
			concurrency: DIRECT_RENDER_CONCURRENCY,
			key: (queued) => queued.presentKey,
			release: (queued) => queued.textures?.splice(0),
		},
	);

	// Cache the last successfully-rendered frame descriptor. `NativeYoloTrackingMethod`
	// reads it to invoke `tracker_detect` on the same scene the preview just saw.
	// Set inside `doRender`; reset when compositor tears down.
	private lastRenderedFrame: FrameDescriptor | null = null;
	private previewCache: Pick<
		CodecVideoCacheService,
		"hasPendingSeek" | "isSuspended" | "releaseAll" | "resumeSessions"
	> | null = null;

	bindPreviewVideoCache(
		cache: Pick<
			CodecVideoCacheService,
			"hasPendingSeek" | "isSuspended" | "releaseAll" | "resumeSessions"
		> | null,
	): void {
		this.previewCache = cache;
		if (cache !== null) {
			this.previewSessionDraining = false;
			this.previewFailureReported = false;
		}
	}

	async resumePreviewSession(
		cache: Pick<
			CodecVideoCacheService,
			"hasPendingSeek" | "isSuspended" | "releaseAll" | "resumeSessions"
		> | null,
	): Promise<void> {
		await this.awaitSessionRelease();
		this.bindPreviewVideoCache(cache);
	}

	constructor({
		fallback = new WasmCompositor(),
		invokeCommand = invoke,
		hasPendingNativeFrames,
		gpuPresentation = getCurrentPlatform() === "windows",
		onPreviewFailure = async (error) => {
			const { featureRegistry } = await import("@/lib/plugins/registry");
			const detail = error instanceof Error ? error.message : String(error);
			console.warn(
				"[NativeCompositor] native GPU preview failed; selecting the Public pair",
				error,
			);
			try {
				const { toast } = await import("sonner");
				toast.error("Native preview failed; switched back to WebCodecs", {
					description: detail,
				});
			} catch {
				// Non-UI/test environments may not mount toast consumers.
			}
			const selectedBackend = featureRegistry
				.getCodecBackendRouter()
				.getSnapshot().selected;
			if (
				selectedBackend !== null &&
				selectedBackend !== "web" &&
				!(await featureRegistry.selectCodecBackend("web"))
			)
				throw new Error("Public codec/GPU pair activation failed");
		},
	}: {
		fallback?: WasmCompositor;
		invokeCommand?: typeof invoke;
		hasPendingNativeFrames?: () => boolean;
		gpuPresentation?: boolean;
		onPreviewFailure?: (error: unknown) => Promise<void>;
	} = {}) {
		const effectiveHasPendingNativeFrames =
			hasPendingNativeFrames ??
			(() => this.previewCache?.hasPendingSeek() ?? false);
		this.fallback = fallback;
		this.gpuPresentation = gpuPresentation;
		this.onPreviewFailure = onPreviewFailure;
		this.invokeCommand = async (command, args, options) => {
			const renderCommand = [
				"gpu_render_frame",
				"gpu_run_program_passes",
			].includes(command);
			const requestId = renderCommand ? crypto.randomUUID() : undefined;
			const commandArgs = requestId ? { ...args, requestId } : args;
			try {
				return await invokeCommand(command, commandArgs, options);
			} catch (error) {
				if (["gpu_render_frame", "gpu_run_program_passes"].includes(command)) {
					const failure = new RenderFailure(error);
					throw new RenderFailure({
						...failure,
						message: failure.message,
						requestId,
					});
				}
				throw error;
			}
		};
		this.hasPendingNativeFrames = effectiveHasPendingNativeFrames;
	}

	/** Explicit development diagnostic; Rust enforces the build gate as well.
	 * JS and Rust observations have separate times and are never atomic.
	 */
	async diagnosticTextureSnapshot(requestId: string) {
		if (process.env.NODE_ENV === "production") {
			throw new Error("Texture diagnostics are unavailable in production");
		}
		if (!/^[a-zA-Z0-9-]{1,64}$/.test(requestId)) {
			throw new Error("Invalid diagnostic request ID");
		}
		const sampledAtMs = Date.now();
		const possiblyTruncated = this.nativeTextureIds.size > 128;
		const mappings = [...this.nativeTextureIds.entries()].slice(0, 128);
		const key = async (id: string) => {
			const bytes = new TextEncoder().encode(`${requestId}\0${id}`);
			const hash = await crypto.subtle.digest("SHA-256", bytes);
			return [...new Uint8Array(hash)]
				.map((byte) => byte.toString(16).padStart(2, "0"))
				.join("");
		};
		const entries = await Promise.all(
			mappings.map(async ([logical, native]) => ({
				logicalKey: await key(logical),
				textureKey: await key(native),
				publicationState: "mapping-only" as const,
			})),
		);
		const native = decodeNativeTextureSnapshot(
			await this.invokeCommand("gpu_texture_snapshot", { requestId }),
			requestId,
		);
		return {
			requestId,
			js: { sampledAtMs, possiblyTruncated, entries },
			native,
		};
	}

	private maxRenderDimension(): number {
		if (IS_ANDROID) return ANDROID_PREVIEW_MAX_DIMENSION;
		return this.gpuPresentation
			? MAX_GPU_PREVIEW_DIMENSION
			: MAX_RENDER_DIMENSION;
	}

	ensureInitialized({ width, height }: { width: number; height: number }) {
		this.requestedSize = { width, height };
		if (this.fallbackActive) {
			return this.fallback.ensureInitialized({ width, height });
		}
		const capped = cappedSize(width, height, this.maxRenderDimension());
		const canvas = this.ensurePresenter();
		// TextureStream presentation owns the physical canvas size. Resetting
		// it here makes every prepare/copy alternate between two allocations
		// before the browser copy settles.
		if (
			!this.gpuPresentation &&
			(canvas.width !== capped.width || canvas.height !== capped.height)
		) {
			canvas.width = capped.width;
			canvas.height = capped.height;
		}
		return this.ensureInitPromise();
	}

	/**
	 * Ensure the GPU session exists without touching the presentation
	 * canvas. Backend activation (codec settings switches) calls this; a
	 * size-carrying `ensureInitialized` there would resize the live preview
	 * canvas to the probe size and clear it to black for a frame.
	 *
	 * This also repairs a host session that went away after `gpu_init`
	 * resolved. The preview keeps decoding on the main thread when a scene
	 * needs Adaptive/plugin stitching, and every one of those decodes lands in
	 * the host GPU through the plugin's texture callback. Once the host owns no
	 * runtime that callback answers "GPU not initialized" (status 1), the
	 * decoded frames are dropped and the frame cache never fills. Publishing
	 * the session again here — before the first such upsert — is what keeps the
	 * main-thread path alive.
	 */
	async ensureGpuReady(): Promise<void> {
		if (this.fallbackActive) return;
		await this.awaitSessionRelease();
		if (this.fallbackActive) return;
		if (this.gpuSessionVerified && this.gpuReady) {
			this.ensurePresenter();
			return;
		}
		await this.ensureInitPromise();
		if (this.fallbackActive) return;
		if ((await this.hostGpuEpoch()) > 0) {
			this.gpuSessionVerified = true;
			this.ensurePresenter();
			return;
		}
		console.warn(
			"[NativeCompositor] host GPU session is gone; re-initialising before the next submission",
		);
		this.initPromise = null;
		this.gpuReady = false;
		// Let in-flight submissions finish against the retired session before
		// its bookkeeping is dropped, then rebuild against a fresh runtime.
		await this.directQueue.invalidateAndWait().catch((error: unknown) => {
			console.warn(
				"[NativeCompositor] queue did not quiesce before repair:",
				error,
			);
		});
		this.forgetHostGpuState();
		await this.ensureInitPromise();
		if (this.fallbackActive) return;
		if ((await this.hostGpuEpoch()) === 0) {
			throw new Error("GPU runtime is unavailable on the host");
		}
		this.gpuSessionVerified = true;
	}

	/**
	 * Drop everything this side believes the retired host session still owns.
	 * A re-published runtime starts with an empty texture store, so keeping the
	 * upload bookkeeping would make `syncTextures` skip the uploads and every
	 * frame would resolve missing texture ids instead of pixels.
	 */
	private forgetHostGpuState(): void {
		this.previewFailureReported = false;
		this.gpuSessionVerified = false;
		this.programShaders.clear();
		this.programShaderRegistrations.clear();
		this.registeredShaderIds.clear();
		this.shaderRegistrations.clear();
		this.skippedStorageShaderIds.clear();
		this.supportsStorageBuffers = null;
		this.pendingTextures.clear();
		this.pendingLut3dAssets.clear();
		this.pendingImageLoads.clear();
		this.uploadedIds.clear();
		this.uploadedContentHashes.clear();
		this.retainedIds.clear();
		this.nativeTextureIds.clear();
		this.nativeTextureStates.clear();
		this.uploadedSizes.clear();
		this.uploadedSources.clear();
		this.positionOffsets.clear();
		this.lastSubmittedFrame = null;
		this.lastRenderedFrame = null;
	}

	private ensurePresenter(): HTMLCanvasElement {
		if (!this.canvas) {
			this.canvas = document.createElement("canvas");
		}
		if (!this.presenter && !this.gpuPresentation) {
			this.presenter = createRgbaFramePresenter(this.canvas);
		}
		return this.canvas;
	}

	private releasePresenter(): void {
		this.presenter?.dispose();
		this.presenter = null;
		const gpuPresenter = this.gpuPresenter;
		this.gpuPresenter = null;
		void gpuPresenter
			?.dispose()
			.catch((error) =>
				console.warn("[NativeCompositor] GPU presenter cleanup failed", error),
			);
	}

	private track<T>(operation: Promise<T>): Promise<T> {
		this.inFlightOps.add(operation);
		const settle = () => {
			this.inFlightOps.delete(operation);
		};
		operation.then(settle, settle);
		return operation;
	}

	/** Wait for a preview drain or session release that started before this operation. */
	private async awaitSessionRelease(): Promise<void> {
		while (this.previewDrainPromise || this.releasingPromise) {
			await Promise.allSettled(
				[this.previewDrainPromise, this.releasingPromise].filter(
					(pending): pending is Promise<void> => pending !== null,
				),
			);
		}
	}

	private ensureInitPromise(): Promise<void> {
		if (this.initPromise) return this.initPromise;
		this.ensurePresenter();
		this.initPromise = this.initGpu().catch((error) =>
			this.activateFallback(error),
		);
		return this.initPromise;
	}

	/** Host-published GPU session epoch; 0 while the host owns no runtime. */
	private async hostGpuEpoch(): Promise<number> {
		try {
			return await this.invokeCommand<number>("gpu_runtime_epoch");
		} catch (error) {
			console.warn("[NativeCompositor] host GPU session probe failed:", error);
			return 0;
		}
	}

	private async initGpu() {
		try {
			await this.invokeCommand<boolean>("gpu_init");
			this.gpuReady = true;
			await this.registerPluginShaders();
			console.log("[NativeCompositor] host GPU initialized");
		} catch (err) {
			console.error("[NativeCompositor] GPU init failed:", err);
			this.gpuReady = false;
			this.initPromise = null;
			throw err;
		}
	}

	/** Native provider preflight fails before binding an incompatible pair. */
	async ensurePreviewTransport(): Promise<void> {
		const needsPresenter = this.gpuPresentation && !this.gpuPresenter;
		if (needsPresenter && !NativeGpuFramePresenter.supported()) {
			throw new Error(
				"WebView GPU texture streaming unavailable; select the complete Web provider pair",
			);
		}
		// Overlap WebView WebGPU device initialization with host DX12 gpu_init.
		const fallbackGpuReady = needsPresenter
			? this.fallback.ensureGpuReady().then(
					() => null,
					(error: unknown) => ({ error }),
				)
			: null;
		await this.ensureGpuReady();
		if (this.gpuPresentation && !this.gpuPresenter) {
			if (!NativeGpuFramePresenter.supported())
				throw new Error(
					"WebView GPU texture streaming unavailable; select the complete Web provider pair",
				);
			const fallbackFailure = fallbackGpuReady
				? await fallbackGpuReady
				: await this.fallback.ensureGpuReady().then(
						() => null,
						(error: unknown) => ({ error }),
					);
			if (fallbackFailure) throw fallbackFailure.error;
			// Reuse the realm's captured WebGPU device directly when available,
			// falling back to adapter.requestDevice() for test doubles or custom
			// bindings that do not expose interop.
			let device = this.fallback.getProgramWebGpuInterop?.()?.device;
			if (!device) {
				const adapter = await navigator.gpu.requestAdapter();
				if (!adapter) throw new Error("WebGPU preview adapter unavailable");
				device = await adapter.requestDevice();
			}
			this.gpuPresenter = new NativeGpuFramePresenter(
				this.ensurePresenter(),
				device,
				this.invokeCommand,
			);
		}
		await this.gpuPresenter?.prepare();
	}

	private async activateFallback(error: unknown): Promise<void> {
		if (this.gpuPresentation) throw error;
		console.warn("[NativeCompositor] falling back to WASM compositor:", error);
		const wasFallback = this.fallbackActive;
		this.fallbackActive = true;
		this.gpuReady = false;
		if (this.requestedSize) {
			await this.fallback.ensureInitialized(this.requestedSize);
		}
		// getCanvas() now answers with the fallback's element. A mounted preview
		// appended the host canvas once and would otherwise keep presenting into
		// a detached surface, freezing every visible frame after this point.
		if (!wasFallback) this.notifyOutputCanvasChange();
	}

	/**
	 * Announce that `getCanvas()` returns a different element. The preview
	 * surface effect re-attaches on this signal instead of freezing on the
	 * retired canvas.
	 */
	subscribeOutputCanvas(listener: () => void): () => void {
		this.outputCanvasListeners.add(listener);
		return () => {
			this.outputCanvasListeners.delete(listener);
		};
	}

	private notifyOutputCanvasChange(): void {
		for (const listener of [...this.outputCanvasListeners]) {
			try {
				listener();
			} catch (error) {
				console.error(
					"[NativeCompositor] output canvas listener failed:",
					error,
				);
			}
		}
	}
	private registerPluginShaders(): Promise<void> | undefined {
		const pendingShaders: ShaderRegistration[] = [];
		for (const shaders of injectionDispatcher.dispatch(
			"render.shaderRegister",
			undefined,
		)) {
			for (const shader of shaders) {
				if (shader.onProgramPass || shader.stage === "compute") {
					this.programShaders.set(shader.id, shader);
					continue;
				}
				if (
					this.registeredShaderIds.has(shader.id) ||
					this.skippedStorageShaderIds.has(shader.id)
				) {
					continue;
				}
				pendingShaders.push(shader);
			}
		}
		if (pendingShaders.length === 0 && this.supportsStorageBuffers !== null) {
			return undefined;
		}
		return this.flushPendingPluginShaders(pendingShaders);
	}

	private async flushPendingPluginShaders(
		pendingShaders: readonly ShaderRegistration[],
	): Promise<void> {
		if (this.supportsStorageBuffers === null) {
			this.supportsStorageBuffers = await this.invokeCommand<boolean>(
				"gpu_supports_storage_buffers",
			);
		}
		if (pendingShaders.length === 0) return;
		const supportsStorageBuffers = this.supportsStorageBuffers;
		const registrations: Promise<void>[] = [];
		for (const shader of pendingShaders) {
			if (
				this.registeredShaderIds.has(shader.id) ||
				this.skippedStorageShaderIds.has(shader.id)
			) {
				continue;
			}
			if (shader.requiresStorage && !supportsStorageBuffers) {
				this.skippedStorageShaderIds.add(shader.id);
				console.warn(
					`[NativeCompositor] skipping storage-buffer plugin shader "${shader.id}" because the device does not support storage buffers`,
				);
				continue;
			}
			let registration = this.shaderRegistrations.get(shader.id);
			if (!registration) {
				registration = this.registerPluginShader(shader)
					.then(() => {
						this.registeredShaderIds.add(shader.id);
					})
					.finally(() => {
						if (this.shaderRegistrations.get(shader.id) === registration) {
							this.shaderRegistrations.delete(shader.id);
						}
					});
				this.shaderRegistrations.set(shader.id, registration);
			}
			registrations.push(
				registration.catch((err: unknown) => {
					console.warn(
						`[NativeCompositor] failed to register shader "${shader.id}":`,
						err,
					);
				}),
			);
		}
		if (registrations.length > 0) {
			await Promise.all(registrations);
		}
	}

	private registerPluginShader(shader: ShaderRegistration): Promise<void> {
		const { onProgramPass: _onProgramPass, ...signature } = shader;
		return this.invokeCommand("gpu_register_shader", { signature });
	}

	private registerReferencedProgramShaders(
		shaderIds: Iterable<string>,
	): Promise<void> | undefined {
		if (this.programShaders.size === 0) return undefined;
		const seen = new Set<string>();
		const registrations: Promise<void>[] = [];
		for (const shaderId of shaderIds) {
			if (
				!shaderId ||
				seen.has(shaderId) ||
				this.registeredShaderIds.has(shaderId)
			) {
				continue;
			}
			seen.add(shaderId);
			const shader = this.programShaders.get(shaderId);
			if (!shader) continue;
			let registration = this.programShaderRegistrations.get(shader.id);
			if (!registration) {
				registration = this.registerPluginShader(shader)
					.then(() => {
						this.registeredShaderIds.add(shader.id);
					})
					.catch((error: unknown) => {
						if (
							this.programShaderRegistrations.get(shader.id) === registration
						) {
							this.programShaderRegistrations.delete(shader.id);
						}
						throw error;
					});
				this.programShaderRegistrations.set(shader.id, registration);
			}
			registrations.push(registration);
		}
		if (registrations.length === 0) return undefined;
		return Promise.all(registrations).then(() => undefined);
	}

	private registerFrameProgramShaders(
		frame: FrameDescriptor,
	): Promise<void> | undefined {
		if (this.programShaders.size === 0) return undefined;
		return this.registerReferencedProgramShaders(
			collectFramePassShaders(frame),
		);
	}

	private registerProgramPassShaders(
		submission: ProgramPassSubmission,
	): Promise<void> | undefined {
		if (this.programShaders.size === 0) return undefined;
		return this.registerReferencedProgramShaders(
			submission.passes
				.map((pass) => pass.shader)
				.filter((shader): shader is string => typeof shader === "string"),
		);
	}

	getCanvas(): HTMLCanvasElement {
		if (this.fallbackActive) return this.fallback.getCanvas();
		if (!this.canvas) throw new Error("Compositor not initialized");
		return this.canvas;
	}

	invalidateFrameCache(): void {
		if (this.fallbackActive) {
			this.fallback.invalidateFrameCache();
			return;
		}
		this.lastSubmittedFrame = null;
		void this.directQueue.invalidateAndWait();
	}

	async invalidateAndWait(): Promise<void> {
		this.lastSubmittedFrame = null;
		await this.directQueue.invalidateAndWait();
	}

	isLogicalBlockingActive(): boolean {
		if (getCurrentPlatform() !== "windows") return this.isLogicalQueueFull();
		if (this.fallbackActive) return this.fallback.isLogicalBlockingActive();
		return this.directQueue.isActive;
	}

	isLogicalQueueFull(): boolean {
		if (this.fallbackActive) return this.fallback.isLogicalQueueFull();
		// The decoder replaces native textures in place. Do not prepare the next
		// source frame while composition still owns the current texture pair.
		return (
			this.exportActive ||
			this.directQueue.activeCount >= DIRECT_RENDER_CONCURRENCY
		);
	}

	async waitForLogicalIdle(): Promise<void> {
		if (this.fallbackActive) return this.fallback.waitForLogicalIdle();
		await this.directQueue.waitForIdle();
	}

	syncTextures(
		textures: TextureUploadDescriptor[],
		releaseMissing = true,
	): boolean {
		if (this.fallbackActive) {
			this.fallback.syncTextures(textures, releaseMissing);
			return false;
		}
		// A release or preview-session drain is about to clear host video textures;
		// accepting preview uploads now would recreate store entries after retirement.
		if (
			this.releasingPromise ||
			(this.previewSessionDraining && !this.exportActive)
		) {
			return false;
		}
		let changed = false;
		const nextIds = new Set(textures.map((texture) => texture.id));
		if (releaseMissing) {
			for (const id of this.retainedIds) {
				if (nextIds.has(id)) continue;
				changed = true;
				this.pendingTextures.delete(id);
				this.pendingImageLoads.delete(id);
				this.pendingLut3dAssets.delete(id);
				this.uploadedIds.delete(id);
				this.uploadedContentHashes.delete(id);
				this.nativeTextureIds.delete(id);
				this.nativeTextureStates.delete(id);
				this.uploadedSizes.delete(id);
				this.uploadedSources.delete(id);
				this.positionOffsets.delete(id);
				if (this.gpuReady)
					this.invokeCommand("gpu_release_texture", { id }).catch(() => {});
			}
		}

		for (const texture of textures) {
			if (texture.kind === "native-texture") {
				const previous = this.nativeTextureStates.get(texture.id);
				const hasFiniteTimestamp =
					typeof texture.sourceTimestampSeconds === "number" &&
					Number.isFinite(texture.sourceTimestampSeconds);
				const unchanged =
					hasFiniteTimestamp &&
					previous !== undefined &&
					previous.textureId === texture.textureId &&
					previous.sourceTimestampSeconds === texture.sourceTimestampSeconds &&
					previous.width === texture.width &&
					previous.height === texture.height;
				if (!unchanged) {
					changed = true;
				}
				this.nativeTextureIds.set(texture.id, texture.textureId);
				this.nativeTextureStates.set(texture.id, {
					textureId: texture.textureId,
					sourceTimestampSeconds: hasFiniteTimestamp
						? texture.sourceTimestampSeconds
						: undefined,
					width: texture.width,
					height: texture.height,
				});
				this.uploadedSizes.set(texture.id, {
					width: texture.width,
					height: texture.height,
				});
				this.pendingTextures.delete(texture.id);
				this.pendingImageLoads.delete(texture.id);
				continue;
			}
			if (texture.kind === "lut3d") {
				if (this.nativeTextureIds.delete(texture.id)) {
					this.nativeTextureStates.delete(texture.id);
					changed = true;
				}
				if (
					this.uploadedContentHashes.get(texture.id)?.hash !==
					texture.contentHash
				) {
					this.pendingLut3dAssets.set(texture.id, {
						data: texture.data,
						contentHash: texture.contentHash,
					});
					changed = true;
				}
				continue;
			}
			if (
				texture.kind === "video-frame" ||
				texture.kind === "external" ||
				texture.kind === "placeholder"
			) {
				if (
					texture.kind === "placeholder" &&
					this.nativeTextureIds.has(texture.id) &&
					!this.previewSessionDraining &&
					!this.previewCache?.isSuspended?.()
				) {
					this.pendingTextures.delete(texture.id);
					continue;
				}
				if (this.nativeTextureIds.delete(texture.id)) {
					this.nativeTextureStates.delete(texture.id);
					changed = true;
				}
				if (texture.source instanceof HTMLImageElement) {
					const path = assetUrlToPath(texture.source.src);
					if (path) {
						if (!this.uploadedIds.has(texture.id)) {
							this.pendingImageLoads.set(texture.id, path);
							changed = true;
						}
						continue;
					}
				}
				const contentHash =
					"contentHash" in texture ? texture.contentHash : undefined;
				const capped = cappedSize(
					texture.width,
					texture.height,
					this.maxRenderDimension(),
				);
				// An id alone is NOT immutability: a video-frame slot republishes a
				// new sample under the same id every frame. Skip only when the
				// descriptor carries an identical immutable content hash, or when the
				// very same sample object was already uploaded at this size.
				const cached = this.uploadedContentHashes.get(texture.id);
				if (
					cached &&
					contentHash &&
					cached.hash === contentHash &&
					cached.width === capped.width &&
					cached.height === capped.height
				)
					continue;
				const uploadedSource = this.uploadedSources.get(texture.id);
				if (
					!contentHash &&
					uploadedSource?.source === texture.source &&
					uploadedSource.width === capped.width &&
					uploadedSource.height === capped.height
				)
					continue;
				this.pendingTextures.set(texture.id, {
					rgba: extractRgba(texture.source, capped.width, capped.height),
					width: capped.width,
					height: capped.height,
					contentHash,
					source: texture.source,
				});
				changed = true;
				continue;
			}
			if (texture.kind === "rendered") {
				if (this.nativeTextureIds.delete(texture.id)) {
					this.nativeTextureStates.delete(texture.id);
					changed = true;
				}
				const capped = cappedSize(
					texture.width,
					texture.height,
					this.maxRenderDimension(),
				);
				const cached = this.uploadedContentHashes.get(texture.id);
				if (
					cached?.hash === texture.contentHash &&
					cached.width === capped.width &&
					cached.height === capped.height
				) {
					if (this.positionOffsets.delete(texture.id)) {
						changed = true;
					}
					continue;
				}
				if (
					cached &&
					cached.renderContentHash === texture.renderContentHash &&
					texture.renderContentHash &&
					cached.width === capped.width &&
					cached.height === capped.height
				) {
					const nextOffset = {
						dx: (texture.renderPositionX ?? 0) - (cached.renderPositionX ?? 0),
						dy: (texture.renderPositionY ?? 0) - (cached.renderPositionY ?? 0),
					};
					const previousOffset = this.positionOffsets.get(texture.id);
					if (
						!previousOffset ||
						previousOffset.dx !== nextOffset.dx ||
						previousOffset.dy !== nextOffset.dy
					) {
						changed = true;
					}
					this.positionOffsets.set(texture.id, nextOffset);
					continue;
				}
				this.positionOffsets.delete(texture.id);
				const canvas = document.createElement("canvas");
				canvas.width = capped.width;
				canvas.height = capped.height;
				const context = canvas.getContext("2d");
				if (!context) continue;
				if (capped.scale !== 1) context.scale(capped.scale, capped.scale);
				texture.draw(context);
				this.pendingTextures.set(texture.id, {
					rgba: extractRgba(canvas, capped.width, capped.height),
					width: capped.width,
					height: capped.height,
					contentHash: texture.contentHash,
					renderContentHash: texture.renderContentHash,
					renderPositionX: texture.renderPositionX,
					renderPositionY: texture.renderPositionY,
				});
				changed = true;
				continue;
			}
			assertNever(texture);
		}
		if (releaseMissing) this.retainedIds = nextIds;
		if (changed) this.directQueue.clearLastSettledKey();
		return changed;
	}
	render(
		frame: FrameDescriptor,
		textures: TextureUploadDescriptor[] | null = null,
		onSubmitted?: () => void,
	): boolean | Promise<boolean> {
		if (this.fallbackActive) {
			return this.fallback.render(frame, textures);
		}
		if (
			this.releasingPromise ||
			this.previewSessionDraining ||
			this.previewCache?.isSuspended?.()
		) {
			textures?.splice(0);
			return false;
		}
		if (
			!this.gpuReady ||
			this.exportActive ||
			(getCurrentPlatform() !== "windows" && this.hasPendingNativeFrames())
		) {
			textures?.splice(0);
			return false;
		}
		const texturesChanged =
			textures && textures.length > 0
				? this.syncTextures(textures, false)
				: this.pendingTextures.size > 0 ||
					this.pendingImageLoads.size > 0 ||
					this.pendingLut3dAssets.size > 0;
		const resolvedFrame = this.rewriteTextureIds(frame);
		const presentKey = this.buildPresentKey(resolvedFrame, textures);
		return this.directQueue.submit({
			// Freeze source slot identities before another preparation updates
			// the shared mapping while browser delivery is still pending.
			frame: resolvedFrame,
			textures,
			presentKey,
			onSubmitted,
			texturesChanged,
		});
	}

	renderLastFrame(): boolean | Promise<boolean> {
		if (this.fallbackActive) return this.fallback.renderLastFrame();
		if (
			this.releasingPromise ||
			this.previewSessionDraining ||
			this.previewCache?.isSuspended?.()
		) {
			return false;
		}
		if (
			!this.gpuReady ||
			this.exportActive ||
			this.directQueue.isActive ||
			!this.lastSubmittedFrame
		) {
			return false;
		}
		return this.directQueue.submit({
			frame: this.lastSubmittedFrame,
			textures: null,
			presentKey: null,
			texturesChanged: false,
		});
	}

	private sourceIdentity(source: unknown): number | null {
		if (!source || typeof source !== "object") return null;
		let id = this.sourceIdentityIds.get(source);
		if (id === undefined) {
			id = this.nextSourceIdentityId++;
			this.sourceIdentityIds.set(source, id);
		}
		return id;
	}

	private textureFingerprint(
		textures: readonly TextureUploadDescriptor[] | null,
	): unknown[] | null {
		if (!textures || textures.length === 0) {
			if (
				this.pendingTextures.size > 0 ||
				this.pendingImageLoads.size > 0 ||
				this.pendingLut3dAssets.size > 0
			) {
				return null;
			}
			return [];
		}
		const fingerprint: unknown[] = [];
		for (const texture of textures) {
			if (texture.kind === "native-texture") {
				if (
					typeof texture.sourceTimestampSeconds !== "number" ||
					!Number.isFinite(texture.sourceTimestampSeconds)
				) {
					return null;
				}
				fingerprint.push([
					"native",
					texture.id,
					texture.textureId,
					texture.sourceTimestampSeconds,
					texture.width,
					texture.height,
				]);
				continue;
			}
			if (texture.kind === "lut3d") {
				fingerprint.push(["lut3d", texture.id, texture.contentHash]);
				continue;
			}
			if (texture.kind === "rendered") {
				fingerprint.push([
					"rendered",
					texture.id,
					texture.contentHash,
					texture.renderContentHash ?? "",
					texture.renderPositionX ?? 0,
					texture.renderPositionY ?? 0,
					texture.width,
					texture.height,
				]);
				continue;
			}
			if (
				texture.kind === "placeholder" &&
				this.nativeTextureIds.has(texture.id) &&
				!this.previewSessionDraining &&
				!this.previewCache?.isSuspended?.()
			) {
				const retained = this.nativeTextureStates.get(texture.id);
				if (
					!retained ||
					typeof retained.sourceTimestampSeconds !== "number" ||
					!Number.isFinite(retained.sourceTimestampSeconds)
				) {
					return null;
				}
				fingerprint.push([
					"native",
					texture.id,
					retained.textureId,
					retained.sourceTimestampSeconds,
					retained.width,
					retained.height,
				]);
				continue;
			}
			const contentHash =
				"contentHash" in texture ? texture.contentHash : undefined;
			if (contentHash) {
				fingerprint.push([
					texture.kind,
					texture.id,
					contentHash,
					texture.width,
					texture.height,
				]);
				continue;
			}
			if (texture.source instanceof HTMLImageElement) {
				const path = assetUrlToPath(texture.source.src);
				if (path) {
					fingerprint.push([
						"image-path",
						texture.id,
						path,
						texture.width,
						texture.height,
					]);
					continue;
				}
			}
			const identity = this.sourceIdentity(texture.source);
			if (identity === null) return null;
			fingerprint.push([
				texture.kind,
				texture.id,
				identity,
				texture.width,
				texture.height,
			]);
		}
		return fingerprint;
	}

	private buildPresentKey(
		frame: FrameDescriptor,
		textures: readonly TextureUploadDescriptor[] | null,
	): string | null {
		if (frameRequiresUniqueSubmission(frame)) return null;
		const textureSig = this.textureFingerprint(textures);
		if (textureSig === null) return null;
		const keyFrame = frameHasShaderPasses(frame)
			? {
					width: frame.width,
					height: frame.height,
					clear: frame.clear,
					items: frame.items,
					time: frame.time,
				}
			: {
					width: frame.width,
					height: frame.height,
					clear: frame.clear,
					items: frame.items,
				};
		return JSON.stringify({
			scale: this.resolveRenderScale(frame),
			frame: keyFrame,
			textures: textureSig,
		});
	}

	async renderIndependent(
		frame: FrameDescriptor,
		textures: TextureUploadDescriptor[],
	): Promise<OffscreenCanvas | null> {
		if (this.fallbackActive) {
			const result = await this.fallback.renderIndependent(frame, textures);
			return result instanceof OffscreenCanvas ? result : null;
		}
		await this.awaitSessionRelease();
		return this.track(this.renderIndependentInternal(frame, textures));
	}

	async renderIndependentBitmap(
		frame: FrameDescriptor,
		textures: TextureUploadDescriptor[],
		options: { namespace: string; width: number; height: number },
	): Promise<ImageBitmap | null> {
		await this.ensureGpuReady();
		if (this.fallbackActive) {
			return this.fallback.renderIndependentBitmap(frame, textures, options);
		}
		const surface = await this.renderIndependent(frame, textures);
		if (!surface) return null;
		if (frame.width === options.width && frame.height === options.height) {
			return surface.transferToImageBitmap();
		}
		return createImageBitmap(surface, {
			resizeWidth: options.width,
			resizeHeight: options.height,
			resizeQuality: "high",
		});
	}

	private async renderIndependentInternal(
		frame: FrameDescriptor,
		textures: TextureUploadDescriptor[],
	): Promise<OffscreenCanvas | null> {
		if (this.fallbackActive) {
			const result = await this.fallback.renderIndependent(frame, textures);
			return result instanceof OffscreenCanvas ? result : null;
		}
		if (!this.gpuReady) return null;
		const namespaced = namespaceIndependentFrame(
			frame,
			textures,
			`__independent:${++this.independentRenderId}:`,
		);
		if (namespaced.textures.length > 0) {
			this.syncTextures(namespaced.textures, false);
		}
		try {
			const shaderRegistration = this.registerPluginShaders();
			if (shaderRegistration) await shaderRegistration;
			const frameProgramRegistration = this.registerFrameProgramShaders(
				namespaced.frame,
			);
			if (frameProgramRegistration) await frameProgramRegistration;
			if (
				this.pendingTextures.size > 0 ||
				this.pendingImageLoads.size > 0 ||
				this.pendingLut3dAssets.size > 0
			) {
				await this.uploadPendingTextures();
			}
			const renderFrame = this.rewriteTextureIds(
				this.applyPositionOffsets(namespaced.frame),
			);
			const buffer: ArrayBuffer = await this.invokeCommand("gpu_render_frame", {
				frame: renderFrame,
				independent: true,
			});
			const canvas = new OffscreenCanvas(frame.width, frame.height);
			const ctx = canvas.getContext("2d");
			if (!ctx) return null;
			ctx.putImageData(
				new ImageData(new Uint8ClampedArray(buffer), frame.width, frame.height),
				0,
				0,
			);
			return canvas;
		} finally {
			if (namespaced.textureIds.length > 0) {
				for (const id of namespaced.textureIds) {
					this.pendingTextures.delete(id);
					this.pendingImageLoads.delete(id);
					this.uploadedIds.delete(id);
					this.uploadedContentHashes.delete(id);
					this.nativeTextureIds.delete(id);
					this.nativeTextureStates.delete(id);
					this.uploadedSizes.delete(id);
					this.uploadedSources.delete(id);
					this.positionOffsets.delete(id);
				}
				await Promise.all(
					namespaced.textureIds.map((id) =>
						this.invokeCommand("gpu_release_texture", { id }).catch(() => {}),
					),
				);
			}
		}
	}

	/**
	 * Release every GPU texture this compositor holds under `namespace`.
	 * Scene surfaces scope prepared texture ids with the renderer namespace, so
	 * disposing that renderer must release them exactly like the Web compositor
	 * does; without this the native store retains a stale entry per capture.
	 */
	releaseIndependentNamespace(namespace: string): void {
		if (this.fallbackActive) {
			this.fallback.releaseIndependentNamespace?.(namespace);
			return;
		}
		if (!namespace) return;
		// A session release drops every texture host-side; iterating the store
		// here would issue releases against resources already cleared.
		if (this.releasingPromise) return;
		const ids = new Set<string>([
			...this.retainedIds,
			...this.uploadedIds,
			...this.pendingTextures.keys(),
			...this.pendingImageLoads.keys(),
			...this.pendingLut3dAssets.keys(),
			...this.nativeTextureIds.keys(),
		]);
		for (const id of ids) {
			if (!id.startsWith(namespace)) continue;
			// The last presented frame's ids are pruned by the next
			// `syncTextures(releaseMissing)`; releasing them here could pull a
			// texture out from under a render still in flight.
			if (this.retainedIds.has(id)) continue;
			this.pendingTextures.delete(id);
			this.pendingImageLoads.delete(id);
			this.pendingLut3dAssets.delete(id);
			this.uploadedIds.delete(id);
			this.uploadedContentHashes.delete(id);
			this.nativeTextureIds.delete(id);
			this.nativeTextureStates.delete(id);
			this.uploadedSizes.delete(id);
			this.uploadedSources.delete(id);
			this.positionOffsets.delete(id);
			if (this.gpuReady) {
				this.invokeCommand("gpu_release_texture", { id }).catch(() => {});
			}
		}
	}

	supportsExportSurface({
		width,
		height,
	}: {
		width: number;
		height: number;
	}): boolean {
		if (this.fallbackActive) {
			return this.fallback.supportsExportSurface({ width, height });
		}
		return this.gpuReady && width > 0 && height > 0;
	}

	async renderExportFrame(
		frame: FrameDescriptor,
		textures: TextureUploadDescriptor[],
	): Promise<{ canvas: OffscreenCanvas; release(): void }> {
		if (this.fallbackActive) {
			return this.fallback.renderExportFrame(frame, textures);
		}
		await this.awaitSessionRelease();
		return this.track(this.renderExportFrameInternal(frame, textures));
	}

	private async renderExportFrameInternal(
		frame: FrameDescriptor,
		textures: TextureUploadDescriptor[],
	): Promise<{ canvas: OffscreenCanvas; release(): void }> {
		if (this.fallbackActive) {
			return this.fallback.renderExportFrame(frame, textures);
		}
		if (!this.exportActive) {
			throw new Error(
				"Export frame rendering requires active export ownership",
			);
		}
		if (!this.gpuReady) throw new Error("GPU not initialized");
		const shaderRegistration = this.registerPluginShaders();
		if (shaderRegistration) await shaderRegistration;
		const frameProgramRegistration = this.registerFrameProgramShaders(frame);
		if (frameProgramRegistration) await frameProgramRegistration;
		this.syncTextures(textures);
		await this.uploadPendingTextures();
		const rewritten = this.rewriteTextureIds(this.applyPositionOffsets(frame));
		const buffer: ArrayBuffer = await this.invokeCommand("gpu_render_frame", {
			frame: rewritten,
		});
		const canvas = new OffscreenCanvas(frame.width, frame.height);
		const context = canvas.getContext("2d");
		if (!context) throw new Error("Export frame surface has no 2D context");
		context.putImageData(
			new ImageData(new Uint8ClampedArray(buffer), frame.width, frame.height),
			0,
			0,
		);
		return { canvas, release: () => undefined };
	}

	private resolveRenderScale(frame: FrameDescriptor): number {
		const maxDimension = this.maxRenderDimension();
		const maxDim = Math.max(frame.width, frame.height);
		if (maxDim <= maxDimension) return 1;
		return maxDimension / maxDim;
	}

	private scaleFrame(frame: FrameDescriptor): FrameDescriptor {
		const s = this.resolveRenderScale(frame);
		if (s === 1) return frame;
		const scaledWidth = this.gpuPresentation
			? Math.max(2, Math.round((frame.width * s) / 2) * 2)
			: Math.max(1, Math.round(frame.width * s));
		const scaledHeight = this.gpuPresentation
			? Math.max(2, Math.round((frame.height * s) / 2) * 2)
			: Math.max(1, Math.round(frame.height * s));
		const scaleX = frame.width > 0 ? scaledWidth / frame.width : s;
		const scaleY = frame.height > 0 ? scaledHeight / frame.height : s;
		return {
			...frame,
			width: scaledWidth,
			height: scaledHeight,
			items: frame.items.map((item) => {
				if (item.type === "layer") {
					return {
						...item,
						transform: scaleTransform(item.transform, scaleX, scaleY),
					};
				}
				if (item.type === "transition") {
					return {
						...item,
						layerA: {
							...item.layerA,
							transform: scaleTransform(item.layerA.transform, scaleX, scaleY),
						},
						layerB: {
							...item.layerB,
							transform: scaleTransform(item.layerB.transform, scaleX, scaleY),
						},
					};
				}
				return item;
			}),
		};
	}

	private async uploadPendingTextures() {
		const imageEntries = Array.from(this.pendingImageLoads.entries());
		this.pendingImageLoads.clear();
		if (imageEntries.length > 0) {
			await Promise.all(
				imageEntries.map(([id, path]) =>
					this.invokeCommand("texture_load_image", { id, path }).then(() => {
						this.uploadedIds.add(id);
					}),
				),
			);
		}
		const lutEntries = Array.from(this.pendingLut3dAssets.entries());
		this.pendingLut3dAssets.clear();
		if (lutEntries.length > 0) {
			await Promise.all(
				lutEntries.map(([id, { data, contentHash }]) =>
					this.invokeCommand("gpu_upload_lut3d_texture", {
						id,
						data: Array.from(data),
					}).then(() => {
						this.uploadedIds.add(id);
						this.uploadedContentHashes.set(id, {
							hash: contentHash,
							width: 0,
							height: 0,
						});
					}),
				),
			);
		}

		const entries = Array.from(this.pendingTextures.entries());
		this.pendingTextures.clear();
		if (entries.length > 0) {
			await Promise.all(
				entries.map(
					([
						id,
						{
							rgba,
							width,
							height,
							contentHash,
							renderContentHash,
							renderPositionX,
							renderPositionY,
							source,
						},
					]) =>
						this.invokeCommand("gpu_upload_texture_bin", rgba, {
							headers: {
								"x-texture-id": id,
								"x-width": String(width),
								"x-height": String(height),
							},
						}).then(() => {
							this.uploadedIds.add(id);
							this.uploadedSizes.set(id, { width, height });
							this.uploadedSources.set(id, { source, width, height });
							if (contentHash) {
								this.uploadedContentHashes.set(id, {
									hash: contentHash,
									width,
									height,
									renderContentHash,
									renderPositionX,
									renderPositionY,
								});
							}
						}),
				),
			);
		}
	}

	async renderForExport(
		frame: FrameDescriptor,
		timestampSecs: number,
	): Promise<void> {
		await this.awaitSessionRelease();
		return this.track(this.renderForExportInternal(frame, timestampSecs));
	}

	private async renderForExportInternal(
		frame: FrameDescriptor,
		timestampSecs: number,
	): Promise<void> {
		if (!this.gpuReady) throw new Error("GPU not initialized");
		const shaderRegistration = this.registerPluginShaders();
		if (shaderRegistration) await shaderRegistration;
		const frameProgramRegistration = this.registerFrameProgramShaders(frame);
		if (frameProgramRegistration) await frameProgramRegistration;
		await this.uploadPendingTextures();
		const rewrittenFrame = this.rewriteTextureIds(
			this.applyPositionOffsets(frame),
		);
		await invokeNative("native-codec", "export_feed_frame", {
			frame: rewrittenFrame,
			timestampSecs,
		});
	}

	/** True once the native compositor fell back to the public WASM renderer. */
	isFallbackActive(): boolean {
		return this.fallbackActive;
	}

	/** Ensure host GPU and all registered plugin shaders (Direct/Adaptive
	 * panorama, gyro stabilizer, and any deferred frame-referenced shaders)
	 * are installed before native export runs. */
	async ensurePluginShadersRegistered(frame?: FrameDescriptor): Promise<void> {
		await this.ensureGpuReady();
		if (this.fallbackActive) return;
		const registration = this.registerPluginShaders();
		if (registration) await registration;
		if (frame) {
			const deferredRegistration = this.registerFrameProgramShaders(frame);
			if (deferredRegistration) await deferredRegistration;
		}
	}

	/** Export ownership covers encode *and* the GPU surfaces it still holds. */
	isExportActive(): boolean {
		return this.exportActive || this.exportPending;
	}

	async beginExport(size?: { width: number; height: number }): Promise<void> {
		if (size) this.requestedSize = size;
		if (this.fallbackActive) {
			await this.fallback.beginExport(
				size ?? this.requestedSize ?? { width: 1, height: 1 },
			);
			return;
		}
		await this.awaitSessionRelease();
		if (this.exportActive || this.exportPending) {
			throw new Error("Export ownership is already active");
		}
		this.exportPending = true;
		try {
			if (this.gpuReady) {
				await this.invokeCommand("gpu_drain_native_publications");
			}
			this.exportActive = true;
			await this.directQueue.invalidateAndWait();
			// Release idle preview decoder sessions and textures before export
			// opens its own full-resolution decoders and target rings so 4 GB
			// GPUs do not keep duplicate 8K DPB pools resident concurrently.
			if (this.previewCache && !this.previewCache.isSuspended?.()) {
				this.previewSuspendedForExport = true;
				await this.previewCache.releaseAll?.({ suspend: true });
			}
			if (this.gpuReady) {
				await this.invokeCommand("gpu_trim_transient_pools");
			}
		} catch (error) {
			if (this.previewSuspendedForExport) {
				this.previewSuspendedForExport = false;
				this.previewCache?.resumeSessions?.();
			}
			this.exportActive = false;
			throw error;
		} finally {
			this.exportPending = false;
		}
	}

	endExport(): void {
		if (this.fallbackActive) {
			this.fallback.endExport();
			return;
		}
		const wasActive = this.exportActive || this.exportPending;
		this.exportActive = false;
		this.exportPending = false;
		if (wasActive && this.gpuReady) {
			void this.invokeCommand("gpu_trim_transient_pools").catch(
				() => undefined,
			);
		}
		if (this.previewSuspendedForExport) {
			this.previewSuspendedForExport = false;
			this.previewCache?.resumeSessions?.();
		}
	}

	/**
	 * Run provider passes in their own offscreen submission and return the
	 * readbacks they declared. Never presents and never advances the frame
	 * chain; used by the shared prepare/presented lifecycle.
	 */
	async runProgramPasses(
		submission: ProgramPassSubmission,
		textures: readonly unknown[] = [],
	): Promise<readonly FrameReadback[]> {
		if (this.fallbackActive) {
			if (!this.fallback.runProgramPasses) {
				throw new Error("Fallback compositor cannot submit program passes");
			}
			return this.fallback.runProgramPasses(submission, textures);
		}
		await this.awaitSessionRelease();
		return this.track(this.runProgramPassesInternal(submission, textures));
	}

	private async runProgramPassesInternal(
		submission: ProgramPassSubmission,
		textures: readonly unknown[],
	): Promise<readonly FrameReadback[]> {
		if (this.fallbackActive) {
			if (!this.fallback.runProgramPasses) {
				throw new Error("Fallback compositor cannot submit program passes");
			}
			return this.fallback.runProgramPasses(submission, textures);
		}
		if (!this.gpuReady) {
			throw new Error("GPU not initialized for program pass submission");
		}
		const shaderRegistration = this.registerPluginShaders();
		if (shaderRegistration) await shaderRegistration;
		const programRegistration = this.registerProgramPassShaders(submission);
		if (programRegistration) await programRegistration;
		if (textures.length > 0) {
			this.syncTextures(textures as TextureUploadDescriptor[], false);
		}
		// The decoded source/rear must exist on the host before the passes run.
		await this.uploadPendingTextures();
		// Bitmap uploads are capped, so the GPU texture can be smaller than the
		// decoded geometry the provider prepared against. The host rejects a
		// submission whose declared size differs from the resolved texture, and
		// the provider's source geometry stays the full-resolution sample: only
		// the pass submission carries what the pass really runs against.
		const uploaded = this.uploadedSizes.get(submission.sourceTextureId);
		const { nativeGpuStep, ...programPasses } = submission;
		const rewrittenPasses =
			this.nativeTextureIds.size > 0
				? (() => {
						let changed = false;
						const mapped = programPasses.passes.map((pass) => {
							if (typeof pass.auxTextureId !== "string") return pass;
							const nativeId = this.nativeTextureIds.get(pass.auxTextureId);
							if (!nativeId) return pass;
							changed = true;
							return { ...pass, auxTextureId: nativeId };
						});
						return changed ? mapped : programPasses.passes;
					})()
				: programPasses.passes;
		const rewritten = {
			...programPasses,
			passes: rewrittenPasses,
			...(uploaded
				? { sourceWidth: uploaded.width, sourceHeight: uploaded.height }
				: {}),
			sourceTextureId:
				this.nativeTextureIds.get(submission.sourceTextureId) ??
				submission.sourceTextureId,
			...(submission.auxTextureId
				? {
						auxTextureId:
							this.nativeTextureIds.get(submission.auxTextureId) ??
							submission.auxTextureId,
					}
				: {}),
		};
		return decodeFrameReadbacks(
			await this.invokeCommand("gpu_run_program_passes", {
				submission: rewritten,
				...(nativeGpuStep ? { nativeGpuStep } : {}),
			}),
		);
	}

	/** Release the named GPU resources a provider owns ("" clears all). */
	async resetProgramResources(namespace?: string): Promise<void> {
		if (this.fallbackActive) {
			await this.fallback.resetProgramResources?.(namespace);
			return;
		}
		await this.awaitSessionRelease();
		await this.track(this.resetProgramResourcesInternal(namespace));
	}

	private async resetProgramResourcesInternal(
		namespace?: string,
	): Promise<void> {
		await this.invokeCommand("gpu_reset_program_resources", {
			namespace: namespace ?? null,
		});
		this.invalidateFrameCache();
	}

	/**
	 * Release one exact provider namespace without invalidating the shared
	 * frame chain (surface disposal must not disturb the live preview).
	 */
	async releaseProgramResources(namespace: string): Promise<void> {
		if (this.fallbackActive) {
			await this.fallback.releaseProgramResources?.(namespace);
			return;
		}
		if (!namespace) return;
		await this.awaitSessionRelease();
		await this.track(
			this.invokeCommand("gpu_reset_program_resources", {
				namespace,
			}),
		);
	}

	/**
	 * Quiesce active preview composition before retiring decoder-owned GPU
	 * textures (`video:...:frame:0..4`) during a Native -> WebCodecs switch.
	 *
	 * `HeadlessSession` invokes `hostProviderLifecycle("drain")` on the retiring
	 * native codec lease while the main-thread router still reports `"native"`
	 * until `setProviders` finishes. Setting `previewSessionDraining` first
	 * blocks new main-thread `render`/`renderLastFrame` submissions and
	 * suppresses spurious `onPreviewFailure` recovery toasts, while awaiting
	 * `directQueue` and `inFlightOps` before `videoCache.releaseAll({ suspend: true })`
	 * guarantees no active `gpu_preview_stream_present` or `gpu_render_frame`
	 * reads a preview slot after `gpu_release_texture` removes it.
	 */
	async drainPreviewSession(
		cache: Pick<CodecVideoCacheService, "releaseAll"> | null = this
			.previewCache,
	): Promise<void> {
		if (this.isExportActive()) {
			throw new Error(
				"Cannot drain the native preview session while export owns the compositor",
			);
		}
		this.previewSessionDraining = true;
		this.lastSubmittedFrame = null;
		const targetCache = cache ?? this.previewCache;
		if (this.previewDrainPromise) {
			await this.previewDrainPromise;
			await targetCache?.releaseAll?.({ suspend: true });
			return;
		}
		const drain = this.performPreviewSessionDrain(targetCache);
		this.previewDrainPromise = drain;
		try {
			await drain;
		} finally {
			if (this.previewDrainPromise === drain) {
				this.previewDrainPromise = null;
			}
		}
	}

	private async performPreviewSessionDrain(
		cache: Pick<CodecVideoCacheService, "releaseAll"> | null,
	): Promise<void> {
		const failures: unknown[] = [];
		try {
			await this.directQueue.invalidateAndWait();
		} catch (error) {
			failures.push(error);
		}
		while (this.inFlightOps.size > 0) {
			await Promise.allSettled([...this.inFlightOps]);
		}
		for (const id of this.nativeTextureIds.keys()) {
			this.uploadedSizes.delete(id);
		}
		this.nativeTextureIds.clear();
		this.nativeTextureStates.clear();
		this.lastSubmittedFrame = null;
		this.lastRenderedFrame = null;
		try {
			await cache?.releaseAll?.({ suspend: true });
		} catch (error) {
			failures.push(error);
		}
		if (failures.length === 1) throw failures[0];
		if (failures.length > 1) {
			throw new AggregateError(
				failures,
				"Failed to drain the native preview session",
			);
		}
	}

	/**
	 * Release every session-scoped resource for a codec backend switch:
	 * decoder sessions first (so no late decode publishes a texture), then the
	 * JS texture/last-frame/presenter bookkeeping, then the host's textures,
	 * program resources, readback staging and pools. The shared GPU context,
	 * device, pipelines and registered shader programs stay alive, so the next
	 * activation rebuilds into the same runtime.
	 *
	 * Refuses while an export owns the compositor; throwing leaves every
	 * resource in place.
	 */
	async releaseSessionResources(): Promise<void> {
		if (this.fallbackActive) {
			await this.releaseFallbackSessionResources();
			return;
		}
		if (this.isExportActive()) {
			throw new Error(
				"Cannot release the native compositor session while export owns it",
			);
		}
		if (this.releasingPromise) return this.releasingPromise;
		const release = this.performSessionRelease();
		this.releasingPromise = release;
		try {
			await release;
		} finally {
			if (this.releasingPromise === release) this.releasingPromise = null;
		}
	}

	private async performSessionRelease(): Promise<void> {
		const failures: unknown[] = [];
		try {
			await this.directQueue.invalidateAndWait();
		} catch (error) {
			failures.push(error);
		}
		while (this.inFlightOps.size > 0) {
			await Promise.allSettled([...this.inFlightOps]);
		}
		// A decoder that is still publishing into the host store would recreate
		// textures after the release below; close and drain it first.
		try {
			await this.previewCache?.releaseAll?.();
		} catch (error) {
			failures.push(error);
		}
		while (this.inFlightOps.size > 0) {
			await Promise.allSettled([...this.inFlightOps]);
		}
		if (this.isExportActive()) {
			throw new Error(
				"Cannot release the native compositor session while export owns it",
			);
		}
		if (this.gpuReady) {
			try {
				await this.invokeCommand("gpu_release_session_resources");
			} catch (error) {
				failures.push(error);
			}
		}
		this.forgetHostGpuState();
		await this.gpuPresenter?.dispose().catch((error) => failures.push(error));
		this.gpuPresenter = null;
		this.releasePresenter();
		// Force the next activation to re-verify the host session instead of
		// trusting the pre-release probe.
		this.gpuSessionVerified = false;
		if (failures.length === 1) throw failures[0];
		if (failures.length > 1) {
			throw new AggregateError(
				failures,
				"Failed to release the native compositor session resources",
			);
		}
	}

	private async releaseFallbackSessionResources(): Promise<void> {
		await this.fallback.releaseSessionResources();
	}

	private applyPositionOffsets(frame: FrameDescriptor): FrameDescriptor {
		if (this.positionOffsets.size === 0) return frame;
		const offsetLayer = (
			layer: Extract<FrameDescriptor["items"][number], { type: "layer" }>,
		) => {
			const offset = this.positionOffsets.get(layer.textureId);
			return offset
				? {
						...layer,
						transform: {
							...layer.transform,
							centerX: layer.transform.centerX + offset.dx,
							centerY: layer.transform.centerY + offset.dy,
						},
					}
				: layer;
		};
		return {
			...frame,
			items: frame.items.map((item) => {
				if (item.type === "layer") return offsetLayer(item);
				if (item.type === "transition") {
					return {
						...item,
						layerA: offsetLayer(item.layerA),
						layerB: offsetLayer(item.layerB),
					};
				}
				return item;
			}),
		};
	}

	private async renderQueuedDirect(
		queued: QueuedFrame,
		isCurrent: () => boolean,
	): Promise<boolean> {
		if (!isCurrent()) {
			queued.textures?.splice(0);
			return false;
		}
		if (queued.textures) this.syncTextures(queued.textures);
		const shaderRegistration = this.registerPluginShaders();
		if (shaderRegistration) await shaderRegistration;
		const frameProgramRegistration = this.registerFrameProgramShaders(
			queued.frame,
		);
		if (frameProgramRegistration) await frameProgramRegistration;
		await this.uploadPendingTextures();
		if (
			!isCurrent() ||
			this.previewSessionDraining ||
			this.releasingPromise !== null ||
			this.previewCache?.isSuspended?.()
		) {
			return false;
		}

		if (this.fallbackActive) {
			return this.fallback.render(queued.frame, queued.textures ?? undefined);
		}
		const submittedFrame = queued.frame;
		const offsetFrame = this.applyPositionOffsets(submittedFrame);
		const renderedFrame = this.scaleFrame(this.rewriteTextureIds(offsetFrame));
		try {
			if (this.gpuPresentation && !this.gpuPresenter)
				await this.ensurePreviewTransport();
			if (this.gpuPresenter) {
				const presented = await this.gpuPresenter.present(renderedFrame, () => {
					if (isCurrent() && this.gpuPresenter?.browserReady)
						queued.onSubmitted?.();
				});
				if (!presented || !isCurrent()) return false;
				this.lastRenderedFrame = renderedFrame;
				this.lastSubmittedFrame = submittedFrame;
				compositionSampler.tick();
				return true;
			}
			if (this.gpuPresentation)
				throw new Error("native GPU presenter unavailable");
			const buffer = await this.invokeCommand<ArrayBuffer>("gpu_render_frame", {
				frame: renderedFrame,
			});
			if (!isCurrent()) return false;
			this.presentBuffer(buffer, renderedFrame, submittedFrame);
			return true;
		} catch (error) {
			if (this.gpuPresentation) {
				if (
					!isCurrent() ||
					this.previewSessionDraining ||
					this.releasingPromise !== null ||
					this.previewCache?.isSuspended?.()
				) {
					return false;
				}
				// Complete the active queue entry before the shared coordinator
				// drains this provider. Never send opaque native IDs into WASM.
				if (!this.previewFailureReported) {
					this.previewFailureReported = true;
					void Promise.resolve()
						.then(() => this.onPreviewFailure(error))
						.catch((failure) =>
							console.warn(
								"[NativeCompositor] Public pair recovery failed",
								failure,
							),
						);
				}
				return false;
			}
			await this.activateFallback(error);
			return isCurrent()
				? this.fallback.render(queued.frame, queued.textures ?? undefined)
				: false;
		}
	}

	private presentBuffer(
		buffer: ArrayBuffer,
		renderedFrame: FrameDescriptor,
		submittedFrame: FrameDescriptor,
	): void {
		this.lastRenderedFrame = renderedFrame;
		this.lastSubmittedFrame = submittedFrame;
		if (!this.presenter) return;
		this.presenter.present({
			width: renderedFrame.width,
			height: renderedFrame.height,
			pixels: new Uint8Array(buffer),
		});
		compositionSampler.tick();
	}

	// Public accessor for `NativeYoloTrackingMethod` — used only under Tauri
	// where `wasmCompositor === nativeCompositor`. On plain web, this file is
	// not loaded, so the tracker falls back to the wasm path.
	getLastRenderedFrame(): FrameDescriptor | null {
		if (this.fallbackActive) return this.fallback.getLastRenderedFrame();
		return this.lastRenderedFrame;
	}

	downsampleLastFrameRgba(width: number, height: number) {
		if (this.fallbackActive) {
			return this.fallback.downsampleLastFrameRgba(width, height);
		}
		if (!this.lastRenderedFrame || !this.canvas) return null;
		return extractRgba(this.canvas, width, height);
	}

	async downsampleOutputTapRgba(
		captureId: string,
		width: number,
		height: number,
	) {
		if (this.fallbackActive) {
			return this.fallback.downsampleOutputTapRgba(captureId, width, height);
		}
		if (!this.lastRenderedFrame) return null;
		const buffer = await this.track(
			this.invokeCommand<ArrayBuffer>("gpu_sample_output_tap", {
				captureId,
				width,
				height,
			}),
		);
		return buffer.byteLength === width * height * 4
			? new Uint8Array(buffer)
			: null;
	}

	releaseReadbackTap(): void {
		this.fallback.releaseReadbackTap();
	}

	private rewriteTextureIds(frame: FrameDescriptor): FrameDescriptor {
		if (this.nativeTextureIds.size === 0) return frame;

		const rewritePasses = (
			passes: unknown[] | undefined,
		): unknown[] | undefined => {
			if (!passes) return passes;
			let changed = false;
			const result = passes.map((pass) => {
				const p = pass as Record<string, unknown>;
				if (typeof p.auxTextureId === "string") {
					const nativeId = this.nativeTextureIds.get(p.auxTextureId);
					if (nativeId) {
						changed = true;
						return { ...p, auxTextureId: nativeId };
					}
				}
				return pass;
			});
			return changed ? result : passes;
		};
		const rewriteGlobeSource = (
			globe: NonNullable<
				Extract<FrameDescriptor["items"][number], { type: "layer" }>["globe"]
			>,
		): NonNullable<LayerDescriptor["globe"]> => {
			// The host rejects a globe nested inside a globe source
			// (`NestedGlobeNotAllowed`), so one level of reuse is sufficient.
			const source = rewriteLayer(
				globe.source as Extract<
					FrameDescriptor["items"][number],
					{ type: "layer" }
				>,
			);
			return source === globe.source ? globe : { ...globe, source };
		};
		const rewriteLayer = (layer: LayerDescriptor): LayerDescriptor => {
			const nativeId = this.nativeTextureIds.get(layer.textureId);
			const rewrittenPreTransform = rewritePasses(layer.preTransformPasses);
			const rewrittenEffects = layer.effectPassGroups.map(
				(group) => rewritePasses(group) ?? group,
			);
			const nativeMaskId = layer.mask
				? this.nativeTextureIds.get(layer.mask.textureId)
				: undefined;
			// The host resolves a globe's nested source against the same texture
			// store (`compositor.rs` `render_globe_source_erp`). Leaving it
			// unrewritten hands the host a pre-decode id it cannot resolve, so a
			// native-decoded video inside a globe fails with MissingTexture.
			const rewrittenGlobe = layer.globe
				? rewriteGlobeSource(layer.globe)
				: undefined;
			if (
				!nativeId &&
				!nativeMaskId &&
				rewrittenPreTransform === layer.preTransformPasses &&
				rewrittenGlobe === layer.globe &&
				rewrittenEffects.every(
					(group, index) => group === layer.effectPassGroups[index],
				)
			) {
				return layer;
			}
			return {
				...layer,
				textureId: nativeId ?? layer.textureId,
				preTransformPasses:
					rewrittenPreTransform as typeof layer.preTransformPasses,
				effectPassGroups: rewrittenEffects as typeof layer.effectPassGroups,
				...(layer.globe ? { globe: rewrittenGlobe } : {}),
				mask: layer.mask
					? {
							...layer.mask,
							textureId: nativeMaskId ?? layer.mask.textureId,
						}
					: null,
			};
		};

		return {
			...frame,
			items: frame.items.map((item) => {
				if (item.type === "layer") return rewriteLayer(item);
				if (item.type === "transition") {
					const layerA = rewriteLayer(item.layerA);
					const layerB = rewriteLayer(item.layerB);
					return layerA === item.layerA && layerB === item.layerB
						? item
						: { ...item, layerA, layerB };
				}
				return item;
			}),
		};
	}
}

// Two names, one instance. `wasmCompositor` is the drop-in the web
// codebase imports (Vite alias swap); `nativeCompositor` is the
// intent-labeled alias for Tauri-only modules like the native tracker.
export const wasmCompositor = new NativeCompositor();
export const nativeCompositor = wasmCompositor;

function assertNever(value: never): never {
	throw new Error(`Unsupported texture descriptor: ${JSON.stringify(value)}`);
}
