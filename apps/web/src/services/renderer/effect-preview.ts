import { createOffscreenCanvas } from "./canvas-utils";
import {
	completeEffectParams,
	effectsRegistry,
	resolveEffectPasses,
} from "@/lib/effects";
import type { ParamValues } from "@/lib/params";
import type { EffectPass } from "@/lib/effects/types";
import { getCachedLutAssetById } from "@/lib/luts/assets";
import { coreWasmBindings } from "./compositor/wasm-compositor";
import { gpuRenderer, isGpuAvailable } from "@/services/renderer/gpu-renderer";

const PREVIEW_SIZE = 160;
const PREVIEW_IMAGE_PATH = "/effects/preview.jpg";
const MAX_CONCURRENT_AUX_LOADS = 4;

class EffectPreviewService {
	private testSourceCanvas: OffscreenCanvas | HTMLCanvasElement | null = null;
	private previewImageElement: HTMLImageElement | null = null;
	private globalReadyCallbacks = new Set<() => void>();
	private auxReadyCallbacks = new Map<string, Set<() => void>>();
	private auxCanvasCache = new Map<string, OffscreenCanvas>();
	private auxLoading = new Set<string>();
	private auxQueue: { url: string; cacheKey: string }[] = [];

	readonly PREVIEW_SIZE = PREVIEW_SIZE;

	constructor() {
		this.loadPreviewImage();
	}

	onPreviewImageReady({ callback }: { callback: () => void }): () => void {
		this.globalReadyCallbacks.add(callback);
		return () => this.globalReadyCallbacks.delete(callback);
	}

	onAuxTextureReady({
		auxTextureId,
		callback,
	}: {
		auxTextureId: string;
		callback: () => void;
	}): () => void {
		let set = this.auxReadyCallbacks.get(auxTextureId);
		if (!set) {
			set = new Set();
			this.auxReadyCallbacks.set(auxTextureId, set);
		}
		set.add(callback);
		const callbacks = set;
		return () => {
			callbacks.delete(callback);
			if (callbacks.size === 0) this.auxReadyCallbacks.delete(auxTextureId);
		};
	}

	isAuxTextureReady(auxTextureId: string): boolean {
		return this.auxCanvasCache.has(auxTextureId);
	}

	ensureAuxTextureLoading(auxTextureId: string): void {
		if (
			this.auxCanvasCache.has(auxTextureId) ||
			this.auxLoading.has(auxTextureId)
		)
			return;
		const url = auxTextureId.replace(/^aux:/, "");
		this.enqueueAuxLoad(url, auxTextureId);
	}

	renderPreview({
		params,
		targetCanvas,
		effectType,
		uniformDimensions,
	}: {
		effectType: string;
		params?: ParamValues | null;
		targetCanvas: HTMLCanvasElement;
		uniformDimensions?: { width: number; height: number };
	}): void {
		const size = PREVIEW_SIZE;
		const targetCtx = targetCanvas.getContext(
			"2d",
		) as CanvasRenderingContext2D | null;
		if (!targetCtx) {
			return;
		}

		targetCanvas.width = size;
		targetCanvas.height = size;

		const source = this.getTestSource({ width: size, height: size });
		if (!source) {
			targetCtx.clearRect(0, 0, size, size);
			return;
		}

		try {
			const definition = effectsRegistry.get(effectType);
			const resolvedParams = completeEffectParams(definition, params);
			if (effectType === "effect-lut" && !isGpuAvailable())
				throw new Error("LUT preview requires the WebGPU effects runtime");

			if (
				effectType === "effect-lut" &&
				resolvedParams.lutFormat === "cube-3d"
			) {
				const assetId = resolvedParams.lutAssetId;
				if (typeof assetId !== "string" || !assetId)
					throw new Error("Cube LUT preview has no project asset ID");
				const asset = getCachedLutAssetById(assetId);
				if (!asset || asset.format !== "cube-3d")
					throw new Error(`Cube LUT asset ${assetId} is unavailable`);
				if (!coreWasmBindings.uploadLut3dTexture)
					throw new Error(
						"LUT 3D WASM upload API is unavailable; rebuild WASM",
					);
				coreWasmBindings.uploadLut3dTexture({
					id: `lut3d:${assetId}`,
					data: asset.data,
				});
			}
			const passes = resolveEffectPasses({
				definition,
				effectParams: params ?? {},
				width: uniformDimensions?.width ?? size,
				height: uniformDimensions?.height ?? size,
			});
			const needsAux = passes.some((p) => !!p.auxTextureId);
			const auxSource = this.resolveAuxTexture(passes);
			if (needsAux && !auxSource) {
				targetCtx.clearRect(0, 0, size, size);
				if (effectType !== "effect-lut")
					targetCtx.drawImage(source, 0, 0, size, size);
				return;
			}

			const result = this.applyGpuEffect({
				source,
				width: size,
				height: size,
				passes,
				auxSource,
			});

			targetCtx.drawImage(result, 0, 0, size, size);
		} catch (error) {
			console.warn("Failed to render effect preview", { effectType, error });
			targetCtx.clearRect(0, 0, size, size);
			if (effectType !== "effect-lut")
				targetCtx.drawImage(source, 0, 0, size, size);
		}
	}

	private resolveAuxTexture(passes: EffectPass[]): OffscreenCanvas | undefined {
		for (const pass of passes) {
			if (!pass.auxTextureId) continue;
			const cached = this.auxCanvasCache.get(pass.auxTextureId);
			if (cached) return cached;
			this.ensureAuxTextureLoading(pass.auxTextureId);
		}
		return undefined;
	}

	private enqueueAuxLoad(url: string, cacheKey: string): void {
		if (this.auxLoading.has(cacheKey) || this.auxCanvasCache.has(cacheKey))
			return;
		if (this.auxLoading.size < MAX_CONCURRENT_AUX_LOADS) {
			this.startAuxLoad(url, cacheKey);
		} else {
			this.auxQueue.push({ url, cacheKey });
		}
	}

	private startAuxLoad(url: string, cacheKey: string): void {
		this.auxLoading.add(cacheKey);
		const img = new Image();
		img.onload = () => {
			const canvas = new OffscreenCanvas(img.naturalWidth, img.naturalHeight);
			const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
			ctx.drawImage(img, 0, 0);
			this.auxCanvasCache.set(cacheKey, canvas);
			this.auxLoading.delete(cacheKey);
			const callbacks = this.auxReadyCallbacks.get(cacheKey);
			if (callbacks) {
				for (const cb of callbacks) cb();
			}
			this.drainQueue();
		};
		img.onerror = () => {
			this.auxLoading.delete(cacheKey);
			this.drainQueue();
		};
		img.src = url;
	}

	private drainQueue(): void {
		while (
			this.auxQueue.length > 0 &&
			this.auxLoading.size < MAX_CONCURRENT_AUX_LOADS
		) {
			const next = this.auxQueue.shift();
			if (!next) break;
			if (!this.auxCanvasCache.has(next.cacheKey)) {
				this.startAuxLoad(next.url, next.cacheKey);
			}
		}
	}

	private notifyGlobalReady(): void {
		for (const callback of this.globalReadyCallbacks) {
			callback();
		}
	}

	private loadPreviewImage(): void {
		if (typeof window === "undefined") return;
		const image = new Image();
		image.onload = () => {
			this.testSourceCanvas = null;
			this.notifyGlobalReady();
		};
		image.src = PREVIEW_IMAGE_PATH;
		this.previewImageElement = image;
	}

	private createTestSource({
		width,
		height,
	}: {
		width: number;
		height: number;
	}): OffscreenCanvas | HTMLCanvasElement | null {
		const isImageReady =
			this.previewImageElement?.complete &&
			(this.previewImageElement.naturalWidth ?? 0) > 0;
		if (!isImageReady || !this.previewImageElement) {
			return null;
		}

		const canvas = createOffscreenCanvas({ width, height });
		const ctx = canvas.getContext("2d") as
			| CanvasRenderingContext2D
			| OffscreenCanvasRenderingContext2D
			| null;
		if (!ctx) {
			throw new Error("failed to get 2d context for test source");
		}
		ctx.drawImage(this.previewImageElement, 0, 0, width, height);
		return canvas;
	}

	private getTestSource({
		width,
		height,
	}: {
		width: number;
		height: number;
	}): CanvasImageSource | null {
		if (
			!this.testSourceCanvas ||
			this.testSourceCanvas.width !== width ||
			this.testSourceCanvas.height !== height
		) {
			this.testSourceCanvas = this.createTestSource({ width, height });
		}
		return this.testSourceCanvas;
	}

	private applyGpuEffect({
		source,
		width,
		height,
		passes,
		auxSource,
	}: {
		source: CanvasImageSource;
		width: number;
		height: number;
		passes: EffectPass[];
		auxSource?: OffscreenCanvas;
	}): OffscreenCanvas | HTMLCanvasElement {
		return gpuRenderer.applyEffect({
			source,
			width,
			height,
			passes,
			auxSource,
		}) as OffscreenCanvas | HTMLCanvasElement;
	}
}

export const effectPreviewService = new EffectPreviewService();
