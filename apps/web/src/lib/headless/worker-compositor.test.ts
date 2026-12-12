import { expect, spyOn, test } from "bun:test";
import * as wasm from "rimecut-wasm";
import { WorkerCompositor } from "./worker-compositor";
import {
	coreWasmBindings,
	WasmCompositor,
} from "@/services/renderer/compositor/wasm-compositor";
import type {
	FrameDescriptor,
	RenderedTextureDescriptor,
} from "@/services/renderer/compositor/types";

test("paused Worker preview presents texture edits even when the frame descriptor is unchanged", async () => {
	const previousCanvas = globalThis.OffscreenCanvas;
	class RasterCanvas {
		constructor(
			readonly width: number,
			readonly height: number,
		) {}
		getContext() {
			return { clearRect() {} };
		}
	}
	Object.defineProperty(globalThis, "OffscreenCanvas", {
		configurable: true,
		value: RasterCanvas,
	});
	let presents = 0;
	const compositor = new WasmCompositor({
		...coreWasmBindings,
		uploadTexture() {},
		renderFrame() {
			presents++;
		},
	});
	const worker = new WorkerCompositor(
		{
			surfaceId: "preview",
			kind: "offscreen-canvas",
			width: 16,
			height: 8,
			version: 1,
		},
		new OffscreenCanvas(16, 8),
	);
	// Keep the real Worker -> WasmCompositor rendering/cache path;
	// only GPU initialization and texture upload are unavailable in Bun.
	Reflect.set(worker, "compositor", compositor);
	const frame: FrameDescriptor = {
		width: 16,
		height: 8,
		time: 0,
		clear: { color: [0, 0, 0, 1] },
		items: [
			{
				type: "layer",
				textureId: "title",
				transform: {
					centerX: 8,
					centerY: 4,
					width: 16,
					height: 8,
					rotationDegrees: 0,
					flipX: false,
					flipY: false,
				},
				opacity: 1,
				blendMode: "normal",
				effectPassGroups: [],
				mask: null,
			},
		],
	};
	const texture = (contentHash: string): RenderedTextureDescriptor => ({
		kind: "rendered",
		id: "title",
		width: 16,
		height: 8,
		contentHash,
		draw() {},
	});
	try {
		await worker.render(frame, [texture("original")]);
		await worker.render(frame, [texture("original")]);
		await worker.render(frame, [texture("original")]);
		const beforeEdit = presents;
		await worker.render(frame, [texture("edited")]);
		expect(presents).toBe(beforeEdit + 1);
		await worker.render(frame, [texture("edited")]);
		await worker.render(frame, [texture("edited")]);
		const settled = presents;
		await worker.render(frame, [texture("edited")]);
		expect(presents).toBe(settled);
	} finally {
		if (previousCanvas) {
			Object.defineProperty(globalThis, "OffscreenCanvas", {
				configurable: true,
				value: previousCanvas,
			});
		} else {
			Reflect.deleteProperty(globalThis, "OffscreenCanvas");
		}
	}
});

test("failed surface initialization disposes the unpublished WASM compositor", async () => {
	const initializeGpu = spyOn(wasm, "initializeGpu").mockResolvedValue(
		undefined,
	);
	const failure = new Error(
		"The output surface does not support the required texture format",
	);
	const initializeSurface = spyOn(
		WasmCompositor.prototype,
		"ensureInitialized",
	).mockImplementation(() => {
		throw failure;
	});
	const dispose = spyOn(WasmCompositor.prototype, "dispose").mockResolvedValue(
		undefined,
	);
	const worker = new WorkerCompositor(
		{
			surfaceId: "preview",
			kind: "offscreen-canvas",
			width: 16,
			height: 8,
			version: 1,
		},
		{} as OffscreenCanvas,
	);
	try {
		await expect(worker.initialize()).rejects.toBe(failure);
		expect(dispose).toHaveBeenCalledTimes(1);
		await worker.dispose();
		expect(dispose).toHaveBeenCalledTimes(1);
	} finally {
		initializeGpu.mockRestore();
		initializeSurface.mockRestore();
		dispose.mockRestore();
	}
});

test("ordinary GPU transport failure is remembered and the next frame uses Worker fallback", async () => {
	let arms = 0;
	let reads = 0;
	const compositor = new WasmCompositor({
		...coreWasmBindings,
		armGpuScopes() {
			arms++;
			return true;
		},
		async captureGpuScopeSurface() {
			throw new Error("bitmap interop unavailable");
		},
		releaseGpuScopes() {},
		renderFrame() {},
	});
	Reflect.set(compositor, "canvas", {});
	Reflect.set(compositor, "sessionActive", true);
	const read = spyOn(compositor, "downsampleLastFrameRgba").mockImplementation(
		async () => {
			reads++;
			return null;
		},
	);
	const worker = new WorkerCompositor(
		{
			surfaceId: "preview",
			kind: "offscreen-canvas",
			width: 16,
			height: 8,
			version: 1,
		},
		{} as OffscreenCanvas,
	);
	Reflect.set(worker, "compositor", compositor);
	const frame: FrameDescriptor = {
		width: 16,
		height: 8,
		time: 0,
		clear: { color: [0, 0, 0, 1] },
		items: [],
	};
	try {
		const first = worker.captureScopes(frame, 7);
		await worker.render(frame);
		await expect(first).rejects.toThrow("bitmap interop unavailable");
		const next = worker.captureScopes({ ...frame, time: 1 }, 7);
		await worker.render({ ...frame, time: 1 });
		expect(await next).toBeNull();
		expect(arms).toBe(1);
		expect(reads).toBe(1);
	} finally {
		read.mockRestore();
	}
});
