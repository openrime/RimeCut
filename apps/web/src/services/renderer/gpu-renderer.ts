import {
	applyEffectPasses,
	applyMaskFeather as applyMaskFeatherWasm,
	initializeGpu,
} from "rimecut-wasm";
import type { EffectPass, EffectUniformValue } from "@/lib/effects/types";
import {
	createGpuInitialization,
	type GpuInitialization,
} from "./gpu-initialization";
import { initializeWasmGpuOnce } from "./compositor/wasm-gpu";

let gpuAvailable = false;
let initialization: GpuInitialization | null = null;
const GPU_INIT_TIMEOUT_MS = 3000;
function ensureGpuInitialization(): GpuInitialization {
	if (!initialization) {
		initialization = createGpuInitialization({
			initialize: () => initializeWasmGpuOnce(initializeGpu),
			timeoutMs: GPU_INIT_TIMEOUT_MS,
			onAvailable: () => {
				gpuAvailable = true;
			},
			onUnavailable: (error: unknown) => {
				gpuAvailable = false;
				const message = error instanceof Error ? error.message : String(error);
				console.warn(`GPU renderer unavailable: ${message}`);
			},
			onTimeout: () => {
				if (!gpuAvailable) {
					console.warn(
						`[gpu-renderer] GPU initialization timed out after ${GPU_INIT_TIMEOUT_MS}ms; falling back to degraded mode`,
					);
				}
			},
		});
	}
	return initialization;
}

export function initializeGpuRenderer(): Promise<void> {
	return ensureGpuInitialization().promise;
}

export function subscribeGpuAvailability(listener: () => void): () => void {
	return ensureGpuInitialization().addAvailableListener(listener);
}

export function isGpuAvailable(): boolean {
	return gpuAvailable;
}

export const gpuRenderer = {
	applyEffect({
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
	}): CanvasImageSource {
		if (passes.length === 0 || !gpuAvailable) {
			return source;
		}

		const sourceCanvas = ensureOffscreenCanvas({
			source,
			width,
			height,
			label: "effect source",
		});
		return applyEffectPasses({
			source: sourceCanvas,
			width,
			height,
			passes: serializeEffectPasses(passes),
			...(auxSource ? { auxSource } : {}),
		});
	},

	applyMaskFeather({
		maskCanvas,
		width,
		height,
		feather,
	}: {
		maskCanvas: CanvasImageSource;
		width: number;
		height: number;
		feather: number;
	}): CanvasImageSource {
		if (!gpuAvailable) {
			return maskCanvas;
		}

		const sourceCanvas = ensureOffscreenCanvas({
			source: maskCanvas,
			width,
			height,
			label: "mask source",
		});
		return applyMaskFeatherWasm({
			mask: sourceCanvas,
			width,
			height,
			feather,
		});
	},
};

function ensureOffscreenCanvas({
	source,
	width,
	height,
	label,
}: {
	source: CanvasImageSource;
	width: number;
	height: number;
	label: string;
}): OffscreenCanvas {
	if (source instanceof OffscreenCanvas) {
		return source;
	}

	if (typeof OffscreenCanvas === "undefined") {
		throw new Error(`OffscreenCanvas is required for the GPU ${label}`);
	}

	const canvas = new OffscreenCanvas(width, height);
	const context = canvas.getContext("2d");
	if (!context) {
		throw new Error(`Failed to get 2d context for the GPU ${label}`);
	}
	context.clearRect(0, 0, width, height);
	context.drawImage(source, 0, 0, width, height);
	return canvas;
}

function serializeEffectPasses(passes: EffectPass[]) {
	return passes.map((pass) => ({
		shader: pass.shader,
		uniforms: Object.entries(pass.uniforms).map(([name, value]) => ({
			name,
			value: normalizeUniformValue(value),
		})),
		...(pass.lut3dAssetId ? { lut3dAssetId: pass.lut3dAssetId } : {}),
	}));
}

function normalizeUniformValue(value: EffectUniformValue): number[] {
	return typeof value === "number" ? [value] : value;
}
