import type { FrameItemDescriptor } from "./compositor/types";
import { uploadTexture, renderFrame } from "rimecut-wasm";
import { compositorHost } from "@/services/renderer/compositor/compositor-host";
import {
	transitionsRegistry,
	resolveTransitionUniforms,
} from "@/lib/transitions";
import { buildDefaultParamValues } from "@/lib/registry";
import type { EffectUniformValue } from "@/lib/effects/types";

const PREVIEW_IMAGE_PATH = "/effects/transitions.jpg";
const TEX_A_ID = "__tp_a__";
const TEX_B_ID = "__tp_b__";
const CYCLE_MS = 1500;

class TransitionPreviewService {
	private sourceA: OffscreenCanvas | null = null;
	private sourceB: OffscreenCanvas | null = null;
	private readyCallbacks = new Set<() => void>();
	private scaledCache: {
		w: number;
		h: number;
		a: OffscreenCanvas;
		b: OffscreenCanvas;
	} | null = null;
	private activeAnimations = new Map<
		HTMLCanvasElement,
		{ transitionType: string; startTime: number }
	>();

	constructor() {
		this.loadImage();
	}

	get isReady(): boolean {
		return this.sourceA !== null && this.sourceB !== null;
	}

	onReady(callback: () => void): () => void {
		this.readyCallbacks.add(callback);
		return () => this.readyCallbacks.delete(callback);
	}

	drawStaticPreview(targetCanvas: HTMLCanvasElement): void {
		if (!this.sourceA) return;
		const ctx = targetCanvas.getContext("2d");
		if (!ctx) return;
		ctx.clearRect(0, 0, targetCanvas.width, targetCanvas.height);
		ctx.drawImage(this.sourceA, 0, 0, targetCanvas.width, targetCanvas.height);
	}

	registerAnimation(canvas: HTMLCanvasElement, transitionType: string): void {
		this.activeAnimations.set(canvas, {
			transitionType,
			startTime: performance.now(),
		});
	}

	unregisterAnimation(canvas: HTMLCanvasElement): void {
		this.activeAnimations.delete(canvas);
		this.drawStaticPreview(canvas);
	}

	hasActiveAnimations(): boolean {
		return this.activeAnimations.size > 0;
	}

	tickAnimations(): void {
		if (this.activeAnimations.size === 0) return;

		for (const [canvas, state] of this.activeAnimations) {
			const elapsed = performance.now() - state.startTime;
			const progress = (elapsed % CYCLE_MS) / CYCLE_MS;
			this.renderTransition({
				transitionType: state.transitionType,
				progress,
				targetCanvas: canvas,
			});
		}

		compositorHost.invalidateFrameCache();
	}

	private renderTransition({
		transitionType,
		progress,
		targetCanvas,
	}: {
		transitionType: string;
		progress: number;
		targetCanvas: HTMLCanvasElement;
	}): void {
		if (!this.sourceA || !this.sourceB) return;

		const definition = transitionsRegistry.has(transitionType)
			? transitionsRegistry.get(transitionType)
			: null;
		if (!definition) return;

		let compositorCanvas: HTMLCanvasElement;
		try {
			compositorCanvas = compositorHost.getCanvas();
		} catch {
			return;
		}
		const w = compositorCanvas.width;
		const h = compositorCanvas.height;
		if (w === 0 || h === 0) return;

		const scaled = this.getScaled(w, h);

		const defaultParams = buildDefaultParamValues(definition.params);
		const uniforms = resolveTransitionUniforms({
			definition,
			transitionParams: defaultParams,
			progress,
			width: w,
			height: h,
		});

		try {
			uploadTexture({ id: TEX_A_ID, source: scaled.a, width: w, height: h });
			uploadTexture({ id: TEX_B_ID, source: scaled.b, width: w, height: h });
			renderFrame({
				width: w,
				height: h,
				clear: { color: [0, 0, 0, 1] },
				items: [
					{
						type: "transition",
						layerA: previewLayer(TEX_A_ID, w, h),
						layerB: previewLayer(TEX_B_ID, w, h),
						shader: definition.renderer.shader,
						progress,
						uniforms,
					},
				],
				time: 0,
			});
		} catch {
			this.activeAnimations.clear();
			this.scaledCache = null;
			return;
		}

		const ctx = targetCanvas.getContext("2d");
		if (!ctx) return;
		ctx.drawImage(
			compositorCanvas,
			0,
			0,
			w,
			h,
			0,
			0,
			targetCanvas.width,
			targetCanvas.height,
		);
	}

	private getScaled(w: number, h: number) {
		if (this.scaledCache?.w === w && this.scaledCache.h === h)
			return this.scaledCache;
		const a = new OffscreenCanvas(w, h);
		a.getContext("2d")!.drawImage(this.sourceA!, 0, 0, w, h);
		const b = new OffscreenCanvas(w, h);
		b.getContext("2d")!.drawImage(this.sourceB!, 0, 0, w, h);
		this.scaledCache = { w, h, a, b };
		return this.scaledCache;
	}

	private loadImage(): void {
		if (typeof window === "undefined") return;
		const img = new Image();
		img.onload = () => {
			const w = img.naturalWidth;
			const h = img.naturalHeight;

			const cA = new OffscreenCanvas(w, h);
			const ctxA = cA.getContext("2d");
			if (ctxA) {
				ctxA.drawImage(img, 0, 0);
				this.sourceA = cA;
			}

			const cB = new OffscreenCanvas(w, h);
			const ctxB = cB.getContext("2d");
			if (ctxB) {
				ctxB.translate(w, 0);
				ctxB.scale(-1, 1);
				ctxB.drawImage(img, 0, 0);
				ctxB.setTransform(1, 0, 0, 1, 0, 0);
				ctxB.fillStyle = "rgba(30, 80, 160, 0.35)";
				ctxB.fillRect(0, 0, w, h);
				this.sourceB = cB;
			}

			for (const cb of this.readyCallbacks) cb();
		};

		img.src = PREVIEW_IMAGE_PATH;
	}
}
function previewLayer(
	textureId: string,
	width: number,
	height: number,
): Extract<FrameItemDescriptor, { type: "layer" }> {
	return {
		type: "layer",
		textureId,
		transform: {
			centerX: width / 2,
			centerY: height / 2,
			width,
			height,
			rotationDegrees: 0,
			flipX: false,
			flipY: false,
		},
		opacity: 1,
		blendMode: "normal",
		effectPassGroups: [],
		mask: null,
	};
}

export const transitionPreviewService = new TransitionPreviewService();
