import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { FrameDescriptor, TextureUploadDescriptor } from "../types";
import { coreWasmBindings, WasmCompositor } from "../wasm-compositor";
import { compositorHost } from "../compositor-host";
import { createWorkerThumbnailSamplerContext } from "@/services/thumbnail-cache/sampler-context";
import { namespaceIndependentFrame } from "../independent-frame";

const events: string[] = [];
let uploadedIds: string[] = [];
let releasedIds: string[] = [];
let independentFrameCalls = 0;
let independentSurfaceCalls: Array<{
	surfaceId: string;
	width: number;
	height: number;
}> = [];
let bitmapCalls: Array<{
	source: unknown;
	options: ImageBitmapOptions | undefined;
}> = [];
const surfaceCanvas = { width: 1024, height: 256 } as OffscreenCanvas;

const videoFrame = (timestamp: number) =>
	({
		displayWidth: 4096,
		displayHeight: 3072,
		timestamp,
		close() {},
	}) as VideoFrame;

const mockWasmBindings = {
	getCompositorCanvas: () => ({ width: 16, height: 8 }),
	initCompositor: (width: number, height: number) => {
		events.push(`init:${width}x${height}`);
	},
	initCompositorOffscreen: (
		_canvas: OffscreenCanvas,
		width: number,
		height: number,
	) => {
		events.push(`init-offscreen:${width}x${height}`);
	},
	renderIndependentFrame: async () => {
		independentFrameCalls += 1;
		return new Uint8Array(4);
	},
	renderIndependentFrameSurface: async (options: {
		frame: FrameDescriptor;
		surfaceId: string;
	}) => {
		independentSurfaceCalls.push({
			surfaceId: options.surfaceId,
			width: options.frame.width,
			height: options.frame.height,
		});
		return options.frame.width === surfaceCanvas.width &&
			options.frame.height === surfaceCanvas.height
			? surfaceCanvas
			: ({
					width: options.frame.width,
					height: options.frame.height,
				} as OffscreenCanvas);
	},
	releaseIndependentFrameSurface: (surfaceId: string) => {
		events.push(`release-surface:${surfaceId}`);
	},
	renderFrame: () => {
		events.push("render-frame");
	},
	resizeCompositor: (width: number, height: number) => {
		events.push(`resize:${width}x${height}`);
	},
	uploadTexture: (options: { id: string }) => {
		uploadedIds.push(options.id);
	},
	uploadVideoFrameTexture: (options: { id: string }) => {
		uploadedIds.push(options.id);
	},
	releaseTexture: (id: string) => {
		releasedIds.push(id);
	},
	supportsStorageBuffers: () => false,
};

// The module graph keeps the shared test-utils real-core WASM stub; the
// isolated surface below is driven by explicit host-GPU doubles.

const originalCreateImageBitmap = Object.getOwnPropertyDescriptor(
	globalThis,
	"createImageBitmap",
);
const originalOffscreenCanvas = Object.getOwnPropertyDescriptor(
	globalThis,
	"OffscreenCanvas",
);

class MockOffscreenCanvas {
	width: number;
	height: number;
	constructor(width: number, height: number) {
		this.width = width;
		this.height = height;
	}
}

beforeAll(() => {
	Object.defineProperty(globalThis, "OffscreenCanvas", {
		configurable: true,
		value: MockOffscreenCanvas,
	});
	Object.defineProperty(globalThis, "createImageBitmap", {
		configurable: true,
		value: async (source: unknown, options?: ImageBitmapOptions) => {
			bitmapCalls.push({ source, options });
			const fallback = source as { width?: number; height?: number } | null;
			return {
				width: options?.resizeWidth ?? fallback?.width ?? 0,
				height: options?.resizeHeight ?? fallback?.height ?? 0,
			} as ImageBitmap;
		},
	});
});

afterAll(() => {
	if (originalOffscreenCanvas) {
		Object.defineProperty(
			globalThis,
			"OffscreenCanvas",
			originalOffscreenCanvas,
		);
	} else {
		Reflect.deleteProperty(globalThis, "OffscreenCanvas");
	}
	if (originalCreateImageBitmap) {
		Object.defineProperty(
			globalThis,
			"createImageBitmap",
			originalCreateImageBitmap,
		);
	} else {
		Reflect.deleteProperty(globalThis, "createImageBitmap");
	}
});

const directFrame = (width = 1024, height = 256): FrameDescriptor => ({
	width,
	height,
	clear: { color: [0, 0, 0, 1] },
	items: [],
	time: 0,
});

const videoTexture = (source: VideoFrame): TextureUploadDescriptor => ({
	kind: "video-frame",
	id: "video-1",
	source,
	width: 4096,
	height: 3072,
});

beforeEach(() => {
	events.length = 0;
	uploadedIds = [];
	releasedIds = [];
	independentFrameCalls = 0;
	independentSurfaceCalls = [];
	bitmapCalls = [];
});

test("does not resize the shared preview surface after initialization", async () => {
	const compositor = new WasmCompositor(mockWasmBindings as never);
	// First independent render initializes at 1024x256.
	await compositor.renderIndependent(directFrame(1024, 256), []);
	events.length = 0;
	// A later tick at a different independent size must NOT resize the shared
	// surface — Rust renders to a private texture, and each resize
	// reconfigures the GPU surface and blanks the preview.
	await compositor.renderIndependent(directFrame(640, 320), []);
	expect(
		events.filter((e) => e.startsWith("resize:") || e.startsWith("init")),
	).toEqual([]);
});

test("renders an independent scene to a namespaced bitmap surface", async () => {
	const compositor = new WasmCompositor(mockWasmBindings as never);

	const bitmap = await compositor.renderIndependentBitmap(
		directFrame(),
		[videoTexture(videoFrame(0))],
		{ namespace: "__track:", width: 640, height: 160 },
	);

	expect(bitmap?.width).toBe(640);
	expect(bitmap?.height).toBe(160);
	expect(independentSurfaceCalls).toEqual([
		{ surfaceId: "__track:", width: 1024, height: 256 },
	]);
	expect(bitmapCalls).toEqual([
		{
			source: surfaceCanvas,
			options: {
				resizeWidth: 640,
				resizeHeight: 160,
				resizeQuality: "high",
			},
		},
	]);
	expect(independentFrameCalls).toBe(0);

	compositor.releaseIndependentNamespace("__track:");
	expect(events).toContain("release-surface:__track:");
});

test("matching-dimension independent bitmap submits synchronously without resize resampling", async () => {
	const compositor = new WasmCompositor(mockWasmBindings as never);
	const pending = compositor.renderIndependentBitmap(
		directFrame(192, 192),
		[],
		{ namespace: "sphere-inspector:1:", width: 192, height: 192 },
	);
	// Submission to WASM must happen before yielding a microtask so borrowed
	// preview textures are queued in GPU order before the caller moves on.
	expect(independentSurfaceCalls).toEqual([
		{ surfaceId: "sphere-inspector:1:", width: 192, height: 192 },
	]);
	const bitmap = await pending;
	expect(bitmap).toMatchObject({ width: 192, height: 192 });
	expect(bitmapCalls).toEqual([
		{
			source: { width: 192, height: 192 },
			options: undefined,
		},
	]);
});

test("cold Worker thumbnails initialize their compositor's GPU without a preview surface", async () => {
	let gpuReady = false;
	const compositor = new WasmCompositor({
		...coreWasmBindings,
		...mockWasmBindings,
		async initializeGpu() {
			gpuReady = true;
		},
		initCompositorOffscreen(canvas, width, height) {
			if (!gpuReady) throw new Error("GPU context not initialized");
			mockWasmBindings.initCompositorOffscreen(canvas, width, height);
		},
	});
	const previous = compositorHost.installed;
	compositorHost.install(compositor);
	const owner = createWorkerThumbnailSamplerContext({
		signal: new AbortController().signal,
		namespace: "__thumbnail:cold:",
		waitForIdle: async () => {},
	});
	try {
		const bitmap = await owner.context.renderIndependent?.({
			frame: directFrame(192, 96),
			textures: [],
		});
		expect(bitmap).toMatchObject({ width: 192, height: 96 });
		expect(independentSurfaceCalls).toEqual([
			{ surfaceId: "__thumbnail:cold:", width: 192, height: 96 },
		]);
		owner.dispose();
		expect(events).toContain("release-surface:__thumbnail:cold:");
	} finally {
		owner.dispose();
		compositorHost.install(previous);
	}
});

test("reuses the cached texture across ticks when a stable namespace and the same VideoFrame reference are used", async () => {
	const compositor = new WasmCompositor(mockWasmBindings as never);
	const source = videoFrame(0);
	// Stable namespace across calls (one prefix per forced-ERP tracking leg).
	const a = namespaceIndependentFrame(
		directFrame(),
		[videoTexture(source)],
		"__track:",
	);
	const b = namespaceIndependentFrame(
		directFrame(),
		[videoTexture(source)],
		"__track:",
	);
	expect(a.textureIds).toEqual(b.textureIds);

	await compositor.renderIndependent(directFrame(), [videoTexture(source)], {
		namespace: "__track:",
	});
	expect(uploadedIds.length).toBe(1);
	// Same VideoFrame reference + same namespaced id → cache hit, no re-upload.
	await compositor.renderIndependent(directFrame(), [videoTexture(source)], {
		namespace: "__track:",
	});
	expect(uploadedIds.length).toBe(1);
});

test("releases independent textures when the namespace is disposed", async () => {
	const compositor = new WasmCompositor(mockWasmBindings as never);
	await compositor.renderIndependent(
		directFrame(),
		[videoTexture(videoFrame(0))],
		{
			namespace: "__track:",
		},
	);
	expect(releasedIds.length).toBe(0);
	compositor.releaseIndependentNamespace("__track:");
	expect(releasedIds).toEqual(["__track:video-1"]);
});

test("namespaceIndependentFrame keeps texture ids stable across calls with the same prefix", () => {
	const a = namespaceIndependentFrame(
		directFrame(),
		[videoTexture(videoFrame(0))],
		"__track:",
	);
	const b = namespaceIndependentFrame(
		directFrame(),
		[videoTexture(videoFrame(1))],
		"__track:",
	);
	expect(a.textureIds).toEqual(["__track:video-1"]);
	expect(b.textureIds).toEqual(["__track:video-1"]);
});

test("namespaceIndependentFrame distinct prefixes keep distinct ids", () => {
	const a = namespaceIndependentFrame(
		directFrame(),
		[videoTexture(videoFrame(0))],
		"__a:",
	);
	const b = namespaceIndependentFrame(
		directFrame(),
		[videoTexture(videoFrame(0))],
		"__b:",
	);
	expect(a.textureIds[0]).not.toBe(b.textureIds[0]);
});
