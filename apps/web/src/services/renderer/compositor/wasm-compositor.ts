import * as coreWasm from "rimecut-wasm";
import type { FrameReadback, ProgramPassSubmission } from "@rimecut/api";
import type { PanoramaRuntimeInitContext } from "@rimecut/panorama-contract";
import {
	incrementCounter,
	isRenderPerfEnabled,
	onRenderPerfFrameComplete,
	recordWasmFrameProfile,
} from "@/lib/diagnostics/render-perf";
import { needsGamma22UploadInverse } from "@/lib/media/video-upload-transfer";
import { compositionSampler } from "@/lib/status-bar/raf-sampler";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { LatestPresentQueue } from "../latest-present-queue";
import { collectFramePassShaders } from "./frame-shaders";
import { namespaceIndependentFrame } from "./independent-frame";
import {
	getCompositorFailure,
	guardCompositorBindings,
} from "./guard-bindings";
import { textureUploadPixelCounterName } from "./texture-upload-metrics";
import { initializeWasmGpuOnce } from "./wasm-gpu";
import type {
	ExternalTextureDescriptor,
	FrameDescriptor,
	PlaceholderTextureDescriptor,
	RenderedTextureDescriptor,
	TextureUploadDescriptor,
	VideoFrameTextureDescriptor,
} from "./types";

type RenderedCacheEntry = {
	kind: "rendered";
	canvas: OffscreenCanvas;
	contentHash: string;
	width: number;
	height: number;
};

type ExternalCacheEntry = {
	kind: "external";
	source: CanvasImageSource;
	width: number;
	height: number;
	contentHash?: string;
};

type VideoFrameCacheEntry = {
	kind: "video-frame";
	source: VideoFrame;
	width: number;
	height: number;
	restoreSourceGamma22: boolean;
	preparedFor?: string;
};

type Lut3dCacheEntry = {
	kind: "lut3d";
	contentHash: string;
};
type QueuedFrame = {
	frame: FrameDescriptor;
	textures: TextureUploadDescriptor[] | null;
};

type WasmFrameReadback = {
	id: string;
	bytes: Uint8Array;
	frameIndex: number;
	width?: number;
	height?: number;
};

export type ExportFrameLease = {
	canvas: OffscreenCanvas;
	release(): void;
};

export type WasmCompositorBindings = Omit<
	typeof coreWasm,
	"promoteVideoFrameTexture" | "getProgramWebGpuInterop"
> & {
	promoteVideoFrameTexture?(preparedId: string, renderId: string): boolean;
	uploadLut3dTexture?(options: { id: string; data: Uint8Array }): void;
	releaseLut3dTexture?(id: string): void;
	validateCubeLut?(data: Uint8Array): void;
	runProgramPasses?(submission: unknown): Promise<WasmFrameReadback[]>;
	getProgramWebGpuInterop?: PanoramaRuntimeInitContext["getProgramWebGpuInterop"];
	resetProgramResources?(namespace?: string): void;
	/** Drop the WASM compositor session's GPU resources (not the device). */
	releaseCompositor(): void;
	supportsStorageBuffers?(): boolean;
	renderIndependentFrameSurface?(options: {
		frame: FrameDescriptor;
		surfaceId: string;
	}): Promise<OffscreenCanvas>;
	releaseIndependentFrameSurface?(surfaceId: string): void;
	sampleOutputTap?(captureId: string): Promise<Uint8Array>;
	armGpuScopes?(kindsMask: number, captureId: string): boolean;
	captureGpuScopeSurface?(): Promise<OffscreenCanvas | null | undefined>;
	releaseGpuScopes?(): void;
};

export const coreWasmBindings: WasmCompositorBindings = coreWasm;

/** WASM already returns compacted bytes; only optional fields need normalising. */
function toFrameReadbacks(
	readbacks: readonly WasmFrameReadback[],
): readonly FrameReadback[] {
	return readbacks.map((readback) => ({
		id: readback.id,
		bytes: readback.bytes,
		frameIndex: readback.frameIndex,
		...(readback.width === undefined ? {} : { width: readback.width }),
		...(readback.height === undefined ? {} : { height: readback.height }),
	}));
}

/**
 * Rust's WASM compositor owns a single thread-local `COMPOSITOR_RUNTIME` per
 * loaded WASM module. Multiple `WasmCompositor` instances in the same realm
 * (such as the fallback `wasmCompositor` singleton and per-surface
 * `WorkerCompositor` instances) share that runtime. Track the active JS owner
 * per guarded binding object so taking ownership evicts any displaced owner's
 * cached state and non-owners cannot release a live successor's runtime.
 */
const activeSessionOwners = new WeakMap<object, WasmCompositor>();

export class WasmCompositor {
	private canvas: HTMLCanvasElement | OffscreenCanvas | null = null;
	private readonly rawWasm: WasmCompositorBindings;
	private readonly wasm: WasmCompositorBindings;
	private readonly preparedVideoIds = new Map<string, string>();

	constructor(
		wasm: WasmCompositorBindings = coreWasm,
		private readonly ownedOffscreenCanvas: OffscreenCanvas | null = null,
	) {
		this.rawWasm = wasm;
		this.wasm = guardCompositorBindings(wasm);
	}
	private initializedSize: { width: number; height: number } | null = null;
	private resizeInProgress = false;
	private pendingResize: { width: number; height: number } | null = null;
	private cache = new Map<
		string,
		| RenderedCacheEntry
		| ExternalCacheEntry
		| VideoFrameCacheEntry
		| Lut3dCacheEntry
	>();
	private readonly stagingCanvases = new Map<string, OffscreenCanvas>();
	private lastFrameFingerprint: string | null = null;
	private lastFrameDescriptor: FrameDescriptor | null = null;
	private texturesChangedThisFrame = false;
	private registeredShaderIds = new Set<string>();
	private disposed = false;
	/** True while a WASM compositor session exists behind `canvas`. */
	private sessionActive = false;
	private surfaceKind: "offscreen" | "html" | null = null;
	/** Async compositor work that must settle before the session is released. */
	private readonly inFlightSessionWork = new Set<Promise<unknown>>();
	private independentRenderId = 0;
	private exportActive = false;
	private readonly independentBitmapTails = new Map<string, Promise<void>>();
	private readonly independentNamespaces = new Set<string>();
	private presentedTextureIds = new Set<string>();
	private readonly renderQueue = new LatestPresentQueue<QueuedFrame, null>(
		(queued, isCurrent) => this.presentQueuedFrame(queued, isCurrent),
		{
			release: (queued) => queued.textures?.splice(0),
		},
	);

	private assertHealthy(): void {
		const failure = getCompositorFailure(this.wasm);
		if (failure) throw failure;
	}

	private ownedByOther(): boolean {
		const owner = activeSessionOwners.get(this.wasm);
		return owner !== undefined && owner !== this;
	}

	private ownsActiveSession(): boolean {
		return this.sessionActive && !this.ownedByOther();
	}

	private resetSessionMirrorState(): void {
		this.sessionActive = false;
		this.cache.clear();
		this.preparedVideoIds.clear();
		this.stagingCanvases.clear();
		this.presentedTextureIds.clear();
		this.independentNamespaces.clear();
		this.registeredShaderIds.clear();
		this.lastFrameFingerprint = null;
		this.lastFrameDescriptor = null;
		this.texturesChangedThisFrame = false;
		this.initializedSize = null;
		this.pendingResize = null;
		this.independentRenderId = 0;
	}

	async ensureGpuReady(): Promise<void> {
		if (this.disposed) throw new Error("compositor-disposed");
		await initializeWasmGpuOnce(this.rawWasm.initializeGpu, () =>
			this.wasm.initializeGpu(),
		);
	}

	ensureInitialized({ width, height }: { width: number; height: number }) {
		if (this.disposed) throw new Error("compositor-disposed");
		if (this.exportActive) return;
		this.ensureInitializedForOwner({ width, height });
	}

	private ensureInitializedForOwner({
		width,
		height,
	}: {
		width: number;
		height: number;
	}) {
		this.assertHealthy();
		if (!this.canvas || !this.ownsActiveSession()) {
			this.initializeSession(width, height);
			return;
		}

		if (
			!this.initializedSize ||
			this.initializedSize.width !== width ||
			this.initializedSize.height !== height
		) {
			if (this.resizeInProgress) {
				this.pendingResize = { width, height };
				return;
			}

			const previousSize = this.initializedSize;
			this.resizeInProgress = true;
			try {
				let nextSize: { width: number; height: number } | null = {
					width,
					height,
				};
				while (nextSize) {
					// Publish before entering WASM: WebKitGTK can synchronously cause
					// another owner resize while the canvas dimensions are updated.
					this.initializedSize = nextSize;
					this.wasm.resizeCompositor(nextSize.width, nextSize.height);
					nextSize = this.pendingResize;
					this.pendingResize = null;
				}
			} catch (error) {
				this.initializedSize = previousSize;
				this.pendingResize = null;
				throw error;
			} finally {
				this.resizeInProgress = false;
			}
		}
	}

	/**
	 * Create the WASM compositor session. A released session keeps its canvas
	 * (Rust retains the surface element), so re-initialization targets the same
	 * canvas the host already mounted instead of creating a second surface.
	 */
	private initializeSession(width: number, height: number) {
		const retained = this.canvas;
		const targetOffscreen = retained
			? this.surfaceKind === "offscreen"
				? (retained as OffscreenCanvas)
				: null
			: (this.ownedOffscreenCanvas ??
				(typeof document === "undefined"
					? createBackingCanvas({ width, height })
					: null));
		const previousOwner = activeSessionOwners.get(this.wasm);
		if (targetOffscreen) {
			if (previousOwner && previousOwner !== this) {
				if (typeof this.wasm.releaseCompositor === "function") {
					// Release the displaced runtime before creating the new offscreen
					// surface so Rust unconfigures prior swapchains and independent
					// surfaces cleanly instead of leaking them across replace.
					this.wasm.releaseCompositor();
				}
				activeSessionOwners.delete(this.wasm);
				previousOwner.resetSessionMirrorState();
			}
			this.wasm.initCompositorOffscreen(targetOffscreen, width, height);
			this.canvas = targetOffscreen;
			this.surfaceKind = "offscreen";
		} else {
			this.wasm.initCompositor(width, height);
			this.canvas = this.wasm.getCompositorCanvas() as HTMLCanvasElement;
			this.surfaceKind = "html";
			if (previousOwner && previousOwner !== this) {
				previousOwner.resetSessionMirrorState();
			}
		}
		this.resetSessionMirrorState();
		this.initializedSize = { width, height };
		this.sessionActive = true;
		activeSessionOwners.set(this.wasm, this);
		this.registerPluginShaders();
	}

	getCanvas(): HTMLCanvasElement {
		if (!(this.canvas instanceof HTMLCanvasElement)) {
			throw new Error("Compositor surface is not an HTMLCanvasElement");
		}
		return this.canvas;
	}

	getSurfaceCanvas(): HTMLCanvasElement | OffscreenCanvas {
		if (!this.canvas) throw new Error("Compositor is not initialized");
		return this.canvas;
	}

	syncTextures(
		textures: readonly TextureUploadDescriptor[],
		releaseMissing = true,
	) {
		if (this.disposed) throw new Error("compositor-disposed");
		this.texturesChangedThisFrame = false;
		if (releaseMissing) {
			const nextIds = new Set(textures.map((texture) => texture.id));
			for (const [previousId, cached] of this.cache) {
				if (
					!nextIds.has(previousId) &&
					!(
						cached.kind === "video-frame" &&
						cached.preparedFor &&
						nextIds.has(cached.preparedFor)
					) &&
					![...this.independentNamespaces].some((namespace) =>
						previousId.startsWith(namespace),
					)
				) {
					this.releaseTextureIds([previousId]);
					this.texturesChangedThisFrame = true;
				}
			}
		}

		for (const texture of textures) {
			switch (texture.kind) {
				case "lut3d":
					this.syncLut3dTexture(texture);
					break;
				case "video-frame":
					this.syncVideoFrameTexture(texture);
					break;
				case "external":
				case "placeholder":
					this.syncExternalTexture(texture);
					break;
				case "rendered":
					this.syncRenderedTexture(texture);
					break;
				case "native-texture":
					throw new Error(
						"Native textures are unavailable in the web compositor",
					);
				default:
					assertNever(texture);
			}
		}
	}

	private uploadTextures(textures: TextureUploadDescriptor[]) {
		for (const texture of textures) {
			switch (texture.kind) {
				case "lut3d":
					this.syncLut3dTexture(texture);
					break;
				case "video-frame":
					this.syncVideoFrameTexture(texture);
					break;
				case "external":
				case "placeholder":
					this.syncExternalTexture(texture);
					break;
				case "rendered":
					this.syncRenderedTexture(texture);
					break;
				case "native-texture":
					throw new Error(
						"Native textures are unavailable in the web compositor",
					);
				default:
					assertNever(texture);
			}
		}
	}

	invalidateFrameCache(): void {
		this.lastFrameFingerprint = null;
	}

	renderLastFrame(): boolean | Promise<boolean> {
		this.assertHealthy();
		if (
			this.exportActive ||
			this.renderQueue.isActive ||
			!this.ownsActiveSession() ||
			!this.lastFrameDescriptor
		) {
			return false;
		}
		this.wasm.renderFrame(this.lastFrameDescriptor);
		return true;
	}

	getLastRenderedFrame(): FrameDescriptor | null {
		if (!this.lastFrameDescriptor) return null;
		// Guard against stale descriptors whose textures were released by a
		// later `syncTextures` call. Consumers (e.g. the scope tap) would
		// otherwise trigger a MissingTexture failure inside the wasm
		// compositor. Returning null lets them silently skip and retry on
		// the next tick, after the next render refreshes the descriptor.
		for (const item of this.lastFrameDescriptor.items) {
			// A motion gauge renders procedurally: it has no source texture to
			// release, so the stale-texture guard must not reject it.
			if (
				item.type === "layer" &&
				!item.motion &&
				!this.cache.has(item.textureId)
			)
				return null;
			if (item.type === "transition") {
				for (const layer of [item.layerA, item.layerB]) {
					if (!layer.motion && !this.cache.has(layer.textureId)) return null;
					if (
						(layer.masks ?? []).some((mask) => !this.cache.has(mask.textureId))
					)
						return null;
					for (const pass of layer.preTransformPasses ?? []) {
						if (pass.auxTextureId && !this.cache.has(pass.auxTextureId))
							return null;
					}
					for (const group of layer.effectPassGroups) {
						for (const pass of group) {
							if (pass.auxTextureId && !this.cache.has(pass.auxTextureId))
								return null;
						}
					}
				}
			}
			if (
				(item.type === "layer" || item.type === "sceneEffect") &&
				(item.masks ?? []).some((mask) => !this.cache.has(mask.textureId))
			) {
				return null;
			}
		}
		return this.lastFrameDescriptor;
	}

	async captureLastFrameBitmap(
		width: number,
		height: number,
	): Promise<ImageBitmap | null> {
		if (
			this.disposed ||
			!this.canvas ||
			typeof createImageBitmap !== "function"
		) {
			return null;
		}
		return createImageBitmap(this.canvas, {
			resizeWidth: width,
			resizeHeight: height,
			resizeQuality: "high",
		});
	}

	/** Downsample the last logical frame through the compositor's GPU readback tap. */
	async downsampleLastFrameRgba(
		width: number,
		height: number,
	): Promise<Uint8Array | null> {
		return this.trackSessionWork(this.readDownsampledLastFrame(width, height));
	}

	private async readDownsampledLastFrame(
		width: number,
		height: number,
	): Promise<Uint8Array | null> {
		if (this.disposed || this.ownedByOther() || !this.lastFrameDescriptor)
			return null;
		try {
			this.wasm.ensureScopeTap(width, height);
			return await this.wasm.sampleScopeFrame(this.lastFrameDescriptor);
		} catch (err) {
			console.warn(
				"[compositor] downsampleLastFrameRgba readback failed:",
				err,
			);
			return null;
		}
	}

	/** Downsample a named compositor intermediate captured during presentation. */
	async downsampleOutputTapRgba(
		captureId: string,
		width: number,
		height: number,
	): Promise<Uint8Array | null> {
		return this.trackSessionWork(
			this.readDownsampledOutputTap(captureId, width, height),
		);
	}

	private async readDownsampledOutputTap(
		captureId: string,
		width: number,
		height: number,
	): Promise<Uint8Array | null> {
		if (this.disposed || this.ownedByOther() || !this.wasm.sampleOutputTap)
			return null;
		try {
			this.wasm.ensureScopeTap(width, height);
			return await this.wasm.sampleOutputTap(captureId);
		} catch (err) {
			console.warn(
				`[compositor] output tap '${captureId}' readback failed:`,
				err,
			);
			return null;
		}
	}

	armGpuScopes(kindsMask: number, captureId: string): boolean {
		if (this.ownedByOther()) return false;
		const armed = this.wasm.armGpuScopes?.(kindsMask, captureId) ?? false;
		if (armed) this.lastFrameFingerprint = null;
		return armed;
	}

	captureGpuScopeSurface(): Promise<OffscreenCanvas | null> {
		if (this.ownedByOther()) return Promise.resolve(null);
		return this.trackSessionWork(
			(this.wasm.captureGpuScopeSurface?.() ?? Promise.resolve(null)).then(
				(canvas) => canvas ?? null,
			),
		);
	}

	releaseGpuScopes(): void {
		if (this.ownedByOther()) return;
		this.wasm.releaseGpuScopes?.();
	}

	releaseReadbackTap(): void {
		if (this.ownedByOther()) return;
		this.wasm.releaseScopeTap();
	}

	render(
		frame: FrameDescriptor,
		textures: TextureUploadDescriptor[] | null = null,
	): boolean | Promise<boolean> {
		if (this.disposed) {
			textures?.splice(0);
			return false;
		}
		if (this.exportActive) {
			textures?.splice(0);
			return false;
		}
		if (this.renderQueue.isActive) {
			textures?.splice(0);
			return false;
		}
		if (!this.canvas || !this.ownsActiveSession()) {
			// A released session rebuilds lazily here so the preview keeps
			// rendering even if the caller did not re-run prepare.
			this.ensureInitializedForOwner({
				width: frame.width,
				height: frame.height,
			});
		}
		if (textures) this.syncTextures(textures);
		const presented = this.renderDirect(frame);
		if (presented && textures) {
			this.adoptPresentedTextureIds(textures.map(({ id }) => id));
		}
		return presented;
	}

	private renderDirect(frame: FrameDescriptor): boolean {
		this.assertHealthy();
		this.registerPluginShaders(collectFramePassShaders(frame));
		const fingerprint = this.texturesChangedThisFrame
			? null
			: JSON.stringify(frame);
		if (fingerprint !== null && fingerprint === this.lastFrameFingerprint) {
			incrementCounter({ name: "frameSkipped" });
			return true;
		}
		try {
			this.wasm.renderFrame(frame);
		} catch (error) {
			this.lastFrameFingerprint = null;
			this.lastFrameDescriptor = null;
			throw error;
		}
		this.lastFrameFingerprint = fingerprint;
		this.lastFrameDescriptor = frame;
		compositionSampler.tick();
		if (isRenderPerfEnabled()) {
			recordWasmFrameProfile(
				this.wasm.getLastFrameProfile() as Array<{
					name: string;
					durationMs: number;
				}>,
			);
		}
		onRenderPerfFrameComplete();
		return true;
	}

	private async presentQueuedFrame(
		queued: QueuedFrame,
		isCurrent: () => boolean,
	): Promise<boolean> {
		if (!isCurrent()) {
			queued.textures?.splice(0);
			return false;
		}
		if (!this.canvas || !this.ownsActiveSession()) {
			this.ensureInitializedForOwner({
				width: queued.frame.width,
				height: queued.frame.height,
			});
		}
		if (queued.textures) this.syncTextures(queued.textures);
		const presented = this.renderDirect(queued.frame);
		if (!isCurrent()) return false;
		if (presented && queued.textures) {
			this.adoptPresentedTextureIds(queued.textures.map(({ id }) => id));
		}
		return presented;
	}

	isLogicalBlockingActive(): boolean {
		return this.renderQueue.isActive;
	}
	isLogicalQueueFull(): boolean {
		return this.renderQueue.isAtCapacity;
	}

	debugQueueSnapshot() {
		return this.renderQueue.debugSnapshot();
	}

	waitForLogicalIdle(): Promise<void> {
		return this.renderQueue.waitForIdle();
	}

	/** Cancel queued presentation and wait for the active frame to settle. */
	invalidateAndWait(): Promise<void> {
		return this.renderQueue.invalidateAndWait();
	}

	private trackSessionWork<T>(work: Promise<T>): Promise<T> {
		this.inFlightSessionWork.add(work);
		const settle = () => {
			this.inFlightSessionWork.delete(work);
		};
		void work.then(settle, settle);
		return work;
	}

	/** Wait for every tracked JS-level compositor operation, including its
	 * trailing cache/GPU cleanup, before the session may be dropped. */
	private async drainInFlightSessionWork(): Promise<void> {
		while (
			this.inFlightSessionWork.size > 0 ||
			this.independentBitmapTails.size > 0
		) {
			await Promise.allSettled([
				...this.inFlightSessionWork,
				...this.independentBitmapTails.values(),
			]);
		}
	}

	/** Settle the present queue and every tracked operation before release. */
	private async drainSessionWork(): Promise<void> {
		while (
			this.renderQueue.isActive ||
			this.inFlightSessionWork.size > 0 ||
			this.independentBitmapTails.size > 0
		) {
			await this.renderQueue.invalidateAndWait();
			await this.drainInFlightSessionWork();
		}
	}

	private assertSessionReleaseBinding(): void {
		if (typeof this.wasm.releaseCompositor !== "function") {
			// Never leave a half-released session behind: bindings without the
			// export cannot free the runtime's GPU memory.
			throw new Error(
				"WASM compositor bindings are missing releaseCompositor(); rebuild the WASM package",
			);
		}
	}

	/**
	 * Release the GPU session behind this compositor (codec/provider switch).
	 *
	 * Not a permanent dispose: the shared GPU device and the surface canvas
	 * survive, and the next `ensureInitialized` rebuilds the session on the
	 * same canvas. In-flight presentation, program passes, readbacks, tap
	 * sampling and independent renders are drained first so no mapped readback
	 * or upload outlives the runtime it belongs to. An active export owns a
	 * leased frame texture on this session, so release is refused until it
	 * calls `endExport`.
	 */
	async releaseSessionResources(): Promise<void> {
		if (this.disposed) return;
		if (this.exportActive) {
			// Export still leases a frame texture on this session; the owner
			// must finish the export (endExport) before the session is freed.
			throw new Error(
				"Compositor session cannot be released while export owns it",
			);
		}
		this.assertSessionReleaseBinding();
		await this.drainSessionWork();
		const canReleaseSharedRuntime = !this.ownedByOther();
		this.releaseSessionGpuResources();
		// The scope/output tap owns a readback buffer outside the runtime;
		// drop it only once the runtime release is known to be available and
		// another compositor does not own the shared runtime.
		if (canReleaseSharedRuntime) {
			this.wasm.releaseScopeTap();
		}

		this.resetSessionMirrorState();
		this.independentBitmapTails.clear();
	}

	private releaseSessionGpuResources(): void {
		const owner = activeSessionOwners.get(this.wasm);
		if (owner === this) {
			this.wasm.releaseCompositor();
			activeSessionOwners.delete(this.wasm);
		} else if (owner === undefined) {
			this.wasm.releaseCompositor();
		}
		this.sessionActive = false;
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		if (getCompositorFailure(this.wasm)) {
			// Cleanup exports can trap on the leaked Rust borrow too. The Worker
			// host terminates this realm; a main-thread host requires a reload.
			this.disposed = true;
			if (activeSessionOwners.get(this.wasm) === this) {
				activeSessionOwners.delete(this.wasm);
			}
			this.resetSessionMirrorState();
			this.independentBitmapTails.clear();
			this.canvas = null;
			return;
		}
		this.assertSessionReleaseBinding();
		this.disposed = true;
		await this.renderQueue.invalidateAndWait();
		await this.drainInFlightSessionWork();
		const ownsSharedRuntime = this.ownsActiveSession();
		if (this.exportActive) {
			try {
				if (ownsSharedRuntime) {
					this.wasm.resetExportFrameSurface();
				}
			} finally {
				this.exportActive = false;
			}
		}
		if (ownsSharedRuntime) {
			this.releaseTextureIds([...this.cache.keys()]);
			for (const namespace of this.independentNamespaces) {
				try {
					this.wasm.releaseIndependentFrameSurface?.(namespace);
				} catch (error) {
					console.warn(
						"[compositor] Independent surface disposal failed:",
						error,
					);
				}
			}
		}
		this.releaseSessionGpuResources();
		this.resetSessionMirrorState();
		this.independentBitmapTails.clear();
		this.canvas = null;
	}

	/**
	 * Run provider passes in their own offscreen submission and return their
	 * readbacks. Never presents and never advances the frame chain.
	 */
	async runProgramPasses(
		submission: ProgramPassSubmission,
		textures: readonly unknown[] = [],
	): Promise<readonly FrameReadback[]> {
		return this.trackSessionWork(
			this.executeProgramPasses(submission, textures),
		);
	}

	private async executeProgramPasses(
		submission: ProgramPassSubmission,
		textures: readonly unknown[],
	): Promise<readonly FrameReadback[]> {
		if (submission.nativeGpuStep) {
			throw new Error("Native GPU programs require a native compositor");
		}
		if (textures.length > 0) {
			this.syncTextures(textures as TextureUploadDescriptor[], false);
		}
		if (!this.wasm.runProgramPasses) {
			throw new Error("WASM compositor cannot submit provider program passes");
		}
		// Prepare submissions can run before the first presented frame; the
		// provider's capture shaders must exist on the device by then.
		this.registerPluginShaders(
			new Set(submission.passes.map((pass) => pass.shader)),
		);
		return toFrameReadbacks(await this.wasm.runProgramPasses(submission));
	}

	/** Release the named GPU resources a provider owns ("" clears all). */
	resetProgramResources(namespace?: string): void {
		if (!this.ownedByOther()) {
			this.wasm.resetProgramResources?.(namespace);
		}
		this.invalidateFrameCache();
	}

	/**
	 * Release one exact provider namespace without dropping the shared frame
	 * cache. Surface disposal frees only its own scoped resources.
	 */
	releaseProgramResources(namespace: string): void {
		if (!namespace || this.ownedByOther()) return;
		this.wasm.resetProgramResources?.(namespace);
	}

	async beginExport({
		width,
		height,
	}: {
		width: number;
		height: number;
	}): Promise<void> {
		this.assertHealthy();
		if (this.exportActive)
			throw new Error("Export ownership is already active");
		this.exportActive = true;
		try {
			await this.renderQueue.invalidateAndWait();
			if (!this.canvas || !this.ownsActiveSession()) {
				this.ensureInitializedForOwner({ width, height });
			}
		} catch (error) {
			this.exportActive = false;
			throw error;
		}
	}

	endExport(): void {
		try {
			if (!this.ownedByOther()) {
				this.wasm.resetExportFrameSurface();
			}
		} finally {
			this.exportActive = false;
		}
	}

	supportsExportSurface({
		width,
		height,
	}: {
		width: number;
		height: number;
	}): boolean {
		this.ensureInitializedForOwner({ width, height });
		return this.wasm.supportsExportFrameSurface();
	}

	async renderExportFrame(
		frame: FrameDescriptor,
		textures: TextureUploadDescriptor[],
	): Promise<ExportFrameLease> {
		if (!this.exportActive) {
			throw new Error(
				"Export frame rendering requires active export ownership",
			);
		}
		return this.trackSessionWork(this.renderExportFrameLease(frame, textures));
	}

	private async renderExportFrameLease(
		frame: FrameDescriptor,
		textures: TextureUploadDescriptor[],
	): Promise<ExportFrameLease> {
		if (!this.canvas || !this.ownsActiveSession()) {
			this.ensureInitializedForOwner({
				width: frame.width,
				height: frame.height,
			});
		}
		this.registerPluginShaders(collectFramePassShaders(frame));
		this.syncTextures(textures);
		return this.renderExportFrameDescriptor(frame);
	}

	private async renderExportFrameDescriptor(
		frame: FrameDescriptor,
	): Promise<ExportFrameLease> {
		const canvas = (await this.wasm.renderExportFrame(
			frame,
		)) as OffscreenCanvas;
		let released = false;
		return {
			canvas,
			release: () => {
				if (released) return;
				released = true;
				if (!this.ownedByOther()) {
					this.wasm.releaseExportFrame();
				}
			},
		};
	}

	private releaseTextureIds(textureIds: readonly string[]): void {
		for (const id of textureIds) {
			const entry = this.cache.get(id);
			if (entry?.kind === "video-frame" && entry.preparedFor) {
				this.preparedVideoIds.delete(entry.preparedFor);
			}
			if (entry?.kind === "lut3d") {
				this.wasm.releaseLut3dTexture?.(id);
			} else {
				this.wasm.releaseTexture(id);
			}
			this.cache.delete(id);
			this.stagingCanvases.delete(id);
		}
	}

	private adoptPresentedTextureIds(textureIds: readonly string[]): void {
		const next = new Set(textureIds);
		this.releaseTextureIds(
			[...this.presentedTextureIds].filter((id) => !next.has(id)),
		);
		this.presentedTextureIds = next;
	}
	/**
	 * Render an independent scene (tracking preview, project cover) into a
	 * private texture without touching the shared preview surface.
	 *
	 * Isolation rules:
	 * - Never resizes the shared surface once initialized: Rust renders to a
	 *   private texture, and every `resizeCompositor` call reconfigures the
	 *   GPU surface (blanking the preview and stalling the decoder).
	 * - With a stable `namespace` (one prefix per long-lived consumer, e.g.
	 *   the Worker forced-ERP tracking leg), textures are cached across calls:
	 *   the same VideoFrame reference skips re-upload entirely. The consumer
	 *   must release the namespace via `releaseIndependentNamespace` when done.
	 */
	async renderIndependent(
		frame: FrameDescriptor,
		textures: TextureUploadDescriptor[],
		options?: { namespace?: string },
	): Promise<Uint8Array | CanvasImageSource | null> {
		return this.trackSessionWork(
			this.renderIndependentScene(frame, textures, options),
		);
	}

	private async renderIndependentScene(
		frame: FrameDescriptor,
		textures: TextureUploadDescriptor[],
		options?: { namespace?: string },
	): Promise<Uint8Array | CanvasImageSource | null> {
		if (!this.canvas || !this.ownsActiveSession()) {
			this.ensureInitializedForOwner({
				width: frame.width,
				height: frame.height,
			});
		}
		this.registerPluginShaders(collectFramePassShaders(frame));
		const namespace = options?.namespace;
		const prefix = namespace ?? `__independent:${++this.independentRenderId}:`;
		const namespaced = namespaceIndependentFrame(frame, textures, prefix);
		const persistTextures = namespace !== undefined;
		this.independentNamespaces.add(prefix);
		try {
			this.uploadTextures(namespaced.textures);
			const result = (await this.wasm.renderIndependentFrame(
				namespaced.frame,
			)) as Uint8Array | CanvasImageSource | null;
			return result ?? null;
		} finally {
			if (!persistTextures) {
				this.independentNamespaces.delete(prefix);
				this.releaseTextureIds(namespaced.textureIds);
			}
		}
	}

	/**
	 * Release all GPU textures uploaded under an independent namespace.
	 * Call when the owning consumer (e.g. the Worker forced-ERP tracking
	 * leg) is done.
	 */
	async renderIndependentBitmap(
		frame: FrameDescriptor,
		textures: TextureUploadDescriptor[],
		options: { namespace: string; width: number; height: number },
	): Promise<ImageBitmap | null> {
		return this.trackSessionWork(
			this.renderIndependentSceneBitmap(frame, textures, options),
		);
	}

	private async renderIndependentSceneBitmap(
		frame: FrameDescriptor,
		textures: TextureUploadDescriptor[],
		options: { namespace: string; width: number; height: number },
	): Promise<ImageBitmap | null> {
		if (
			this.disposed ||
			!options.namespace ||
			typeof createImageBitmap !== "function" ||
			!this.wasm.renderIndependentFrameSurface
		) {
			return null;
		}
		const previous = this.independentBitmapTails.get(options.namespace);
		let release!: () => void;
		const current = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tail = previous ? previous.then(() => current) : current;
		this.independentBitmapTails.set(options.namespace, tail);
		if (previous) await previous;
		try {
			if (this.disposed) return null;
			if (!this.canvas || !this.ownsActiveSession()) {
				this.ensureInitializedForOwner({
					width: frame.width,
					height: frame.height,
				});
			}
			this.registerPluginShaders(collectFramePassShaders(frame));
			this.independentNamespaces.add(options.namespace);
			const namespaced = namespaceIndependentFrame(
				frame,
				textures,
				options.namespace,
			);
			this.uploadTextures(namespaced.textures);
			const surface = await this.wasm.renderIndependentFrameSurface({
				frame: namespaced.frame,
				surfaceId: options.namespace,
			});
			if (
				namespaced.frame.width === options.width &&
				namespaced.frame.height === options.height
			) {
				return createImageBitmap(surface);
			}
			return createImageBitmap(surface, {
				resizeWidth: options.width,
				resizeHeight: options.height,
				resizeQuality: "high",
			});
		} finally {
			release();
			if (this.independentBitmapTails.get(options.namespace) === tail) {
				this.independentBitmapTails.delete(options.namespace);
			}
		}
	}

	releaseIndependentNamespace(namespace: string): void {
		if (!namespace) return;
		this.independentNamespaces.delete(namespace);
		const ids = [...this.cache.keys()].filter((id) => id.startsWith(namespace));
		if (this.ownsActiveSession()) {
			this.releaseTextureIds(ids);
			this.wasm.releaseIndependentFrameSurface?.(namespace);
		} else {
			for (const id of ids) {
				const entry = this.cache.get(id);
				if (entry?.kind === "video-frame" && entry.preparedFor) {
					this.preparedVideoIds.delete(entry.preparedFor);
				}
				this.cache.delete(id);
				this.stagingCanvases.delete(id);
			}
		}
		this.independentBitmapTails.delete(namespace);
	}

	supportsStorageBuffers(): boolean {
		return this.wasm.supportsStorageBuffers?.() === true;
	}

	getProgramWebGpuInterop() {
		return this.wasm.getProgramWebGpuInterop?.();
	}

	private registerPluginShaders(programShaders?: ReadonlySet<unknown>) {
		let supportsStorageBuffers = false;
		try {
			supportsStorageBuffers = this.supportsStorageBuffers();
		} catch {
			// The GPU runtime may not be initialized yet when shaders register
			// (WebKit initializes its WebGPU device slowly); the probe throwing
			// must not abort registration for every plugin shader. Rust-side
			// binding validates real storage-buffer support.
			supportsStorageBuffers = true;
		}
		for (const shaders of injectionDispatcher.dispatch(
			"render.shaderRegister",
			undefined,
		)) {
			for (const shader of shaders) {
				if (
					(shader.onProgramPass || shader.stage === "compute") &&
					!programShaders?.has(shader.id)
				) {
					continue;
				}
				if (shader.requiresStorage && !supportsStorageBuffers) {
					console.warn(
						`[wasm] skipping storage-buffer plugin shader "${shader.id}" because the device does not support storage buffers`,
					);
					continue;
				}
				if (this.registeredShaderIds.has(shader.id)) continue;
				try {
					this.wasm.registerPluginShader({
						id: shader.id,
						wgslSource: shader.wgslSource,
						...(shader.stage === undefined ? {} : { stage: shader.stage }),
						...(shader.entryPoint === undefined
							? {}
							: { entryPoint: shader.entryPoint }),
						...(shader.bindings === undefined
							? {}
							: { bindings: shader.bindings }),
						...(shader.withAux === undefined
							? {}
							: { withAux: shader.withAux }),
						...(shader.requiresStorage === undefined
							? {}
							: { requiresStorage: shader.requiresStorage }),
					});
					this.registeredShaderIds.add(shader.id);
					console.debug(`[wasm] registered plugin shader "${shader.id}"`);
				} catch (err) {
					console.warn(`[wasm] failed to register shader "${shader.id}":`, err);
				}
			}
		}
	}

	private syncLut3dTexture(
		texture: Extract<TextureUploadDescriptor, { kind: "lut3d" }>,
	) {
		const previous = this.cache.get(texture.id);
		if (
			previous?.kind === "lut3d" &&
			previous.contentHash === texture.contentHash
		) {
			incrementCounter({ name: "textureCacheHit" });
			return;
		}
		if (!this.wasm.uploadLut3dTexture)
			throw new Error("LUT 3D WASM upload API is unavailable; rebuild WASM");
		this.wasm.uploadLut3dTexture({ id: texture.id, data: texture.data });
		this.cache.set(texture.id, {
			kind: "lut3d",
			contentHash: texture.contentHash,
		});
		this.texturesChangedThisFrame = true;
	}

	private syncExternalTexture(
		texture: ExternalTextureDescriptor | PlaceholderTextureDescriptor,
	) {
		const previous = this.cache.get(texture.id);
		if (
			previous?.kind === "external" &&
			previous.source === texture.source &&
			previous.width === texture.width &&
			previous.height === texture.height &&
			previous.contentHash ===
				("contentHash" in texture ? texture.contentHash : undefined)
		) {
			incrementCounter({ name: "textureCacheHit" });
			return;
		}

		this.texturesChangedThisFrame = true;

		let staging = this.stagingCanvases.get(texture.id);
		if (
			!staging ||
			staging.width !== texture.width ||
			staging.height !== texture.height
		) {
			staging = new OffscreenCanvas(texture.width, texture.height);
			this.stagingCanvases.set(texture.id, staging);
		}

		if (!(texture.source instanceof OffscreenCanvas)) {
			const ctx = staging.getContext("2d");
			if (!ctx) {
				throw new Error(
					`Failed to get 2d context for staging texture ${texture.id}`,
				);
			}
			ctx.clearRect(0, 0, texture.width, texture.height);
			ctx.drawImage(texture.source, 0, 0, texture.width, texture.height);
		}

		this.wasm.uploadTexture({
			id: texture.id,
			source:
				texture.source instanceof OffscreenCanvas ? texture.source : staging,
			width: texture.width,
			height: texture.height,
		});
		incrementCounter({ name: "textureUpload" });
		incrementCounter({
			name: "textureUploadPixels",
			by: texture.width * texture.height,
		});
		incrementCounter({
			name: textureUploadPixelCounterName("external"),
			by: texture.width * texture.height,
		});
		this.cache.set(texture.id, {
			kind: "external",
			source: texture.source,
			width: texture.width,
			height: texture.height,
			contentHash: "contentHash" in texture ? texture.contentHash : undefined,
		});
	}

	private syncRenderedTexture(texture: RenderedTextureDescriptor) {
		const previous = this.cache.get(texture.id);
		if (
			previous?.kind === "rendered" &&
			previous.contentHash === texture.contentHash &&
			previous.width === texture.width &&
			previous.height === texture.height
		) {
			incrementCounter({ name: "textureCacheHit" });
			return;
		}

		this.texturesChangedThisFrame = true;

		const canvas =
			previous?.kind === "rendered" &&
			previous.width === texture.width &&
			previous.height === texture.height
				? previous.canvas
				: createBackingCanvas({
						width: texture.width,
						height: texture.height,
					});

		const ctx = canvas.getContext("2d");
		if (!ctx) {
			throw new Error(`Failed to get 2d context for texture ${texture.id}`);
		}
		ctx.clearRect(0, 0, texture.width, texture.height);
		texture.draw(ctx);

		this.wasm.uploadTexture({
			id: texture.id,
			source: canvas,
			width: texture.width,
			height: texture.height,
		});
		incrementCounter({ name: "textureUpload" });
		incrementCounter({
			name: "textureUploadPixels",
			by: texture.width * texture.height,
		});
		incrementCounter({
			name: textureUploadPixelCounterName("rendered"),
			by: texture.width * texture.height,
		});
		this.cache.set(texture.id, {
			kind: "rendered",
			canvas,
			contentHash: texture.contentHash,
			width: texture.width,
			height: texture.height,
		});
	}

	/**
	 * Upload a VideoFrame directly — zero-copy GPU→GPU path.
	 * The VideoFrame is a GPU texture handle from WebCodecs; the Rust
	 * `uploadVideoFrameTexture` calls copyExternalImageToTexture without any
	 * Canvas 2D detour (red line #6).
	 *
	 * Cached by reference identity: when SyncBuffer's frame-rate gate holds the
	 * same VideoFrame across multiple rAF ticks (e.g. 30fps video on 60fps rAF),
	 * the repeat ticks skip the re-upload.
	 */
	private syncVideoFrameTexture(texture: VideoFrameTextureDescriptor) {
		if (
			!Number.isFinite(texture.width) ||
			!Number.isFinite(texture.height) ||
			texture.width <= 0 ||
			texture.height <= 0 ||
			texture.source.displayWidth <= 0 ||
			texture.source.displayHeight <= 0
		) {
			return;
		}
		const previous = this.cache.get(texture.id);
		const source = texture.preparedFor?.source ?? texture.source;
		const restoreSourceGamma22 =
			texture.restoreSourceGamma22 === true &&
			needsGamma22UploadInverse(texture.source);
		if (
			previous?.kind === "video-frame" &&
			previous.source === source &&
			previous.width === texture.width &&
			previous.height === texture.height &&
			previous.restoreSourceGamma22 === restoreSourceGamma22
		) {
			incrementCounter({ name: "textureCacheHit" });
			return;
		}

		this.texturesChangedThisFrame = true;
		const entry: VideoFrameCacheEntry = {
			kind: "video-frame",
			source,
			width: texture.width,
			height: texture.height,
			restoreSourceGamma22,
		};
		if (!texture.preparedFor) {
			const preparedId = this.preparedVideoIds.get(texture.id);
			const prepared = preparedId ? this.cache.get(preparedId) : undefined;
			if (
				preparedId &&
				prepared?.kind === "video-frame" &&
				prepared.source === source &&
				prepared.width === texture.width &&
				prepared.height === texture.height &&
				prepared.restoreSourceGamma22 === restoreSourceGamma22 &&
				this.wasm.promoteVideoFrameTexture?.(preparedId, texture.id)
			) {
				this.cache.set(texture.id, entry);
				if (previous?.kind === "video-frame") {
					this.cache.set(preparedId, { ...previous, preparedFor: texture.id });
				} else {
					this.releaseTextureIds([preparedId]);
				}
				incrementCounter({ name: "textureCacheHit" });
				return;
			}
		}

		this.wasm.uploadVideoFrameTexture({
			id: texture.id,
			source: texture.source,
			width: texture.width,
			height: texture.height,
			...(restoreSourceGamma22 ? { restoreSourceGamma22 } : {}),
		});
		incrementCounter({ name: "textureUpload" });
		incrementCounter({
			name: "textureUploadPixels",
			by: texture.width * texture.height,
		});
		incrementCounter({
			name: textureUploadPixelCounterName("video-frame"),
			by: texture.width * texture.height,
		});
		if (texture.preparedFor && this.wasm.promoteVideoFrameTexture) {
			entry.preparedFor = texture.preparedFor.id;
			this.preparedVideoIds.set(texture.preparedFor.id, texture.id);
		}
		this.cache.set(texture.id, entry);
	}
}

export const wasmCompositor = new WasmCompositor();

function createBackingCanvas({
	width,
	height,
}: {
	width: number;
	height: number;
}): OffscreenCanvas {
	if (typeof OffscreenCanvas === "undefined") {
		throw new Error("OffscreenCanvas is not supported in this environment");
	}
	return new OffscreenCanvas(width, height);
}

function assertNever(value: never): never {
	throw new Error(`Unsupported texture descriptor: ${JSON.stringify(value)}`);
}
