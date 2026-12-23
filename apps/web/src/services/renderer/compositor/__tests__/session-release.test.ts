import { beforeEach, expect, test } from "bun:test";
import type { ProgramPassSubmission } from "@rimecut/api";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import type { FrameDescriptor, VideoFrameTextureDescriptor } from "../types";
import { coreWasmBindings, WasmCompositor } from "../wasm-compositor";
import { initializeWasmGpuOnce } from "../wasm-gpu";

/**
 * Explicit host-GPU double layered over the real binding surface: the compositor
 * entry points mirror the WASM contract (they fail while no session exists)
 * while release/reset/cold-readback calls behave like the Rust exports.
 */
const createGpuStub = () => {
	const events: string[] = [];
	let initialized = false;
	let surface: OffscreenCanvas | null = null;
	const htmlSurface = { width: 0, height: 0 } as HTMLCanvasElement;

	const requireSession = (operation: string) => {
		if (!initialized) {
			throw new Error(`Compositor is not initialized (${operation})`);
		}
	};

	return {
		...coreWasmBindings,
		events,
		isInitialized: () => initialized,
		getSurface: () => surface,
		releaseCompositor: () => {
			events.push("release-compositor");
			initialized = false;
		},
		initCompositorOffscreen: (
			canvas: OffscreenCanvas,
			width: number,
			height: number,
		) => {
			events.push(`init-offscreen:${width}x${height}`);
			surface = canvas;
			initialized = true;
		},
		initCompositor: (width: number, height: number) => {
			events.push(`init-html:${width}x${height}`);
			surface = null;
			initialized = true;
		},
		getCompositorCanvas: () => htmlSurface,
		resizeCompositor: (width: number, height: number) => {
			requireSession("resize");
			events.push(`resize:${width}x${height}`);
		},
		renderFrame: () => {
			requireSession("renderFrame");
			events.push("render-frame");
		},
		getLastFrameProfile: () => [],
		uploadTexture: (upload: { id: string }) => {
			requireSession("uploadTexture");
			events.push(`upload:${upload.id}`);
		},
		uploadVideoFrameTexture: (upload: { id: string }) => {
			requireSession("uploadVideoFrameTexture");
			events.push(`upload:${upload.id}`);
		},
		registerPluginShader: (signature: { id: string }) => {
			requireSession("registerPluginShader");
			events.push(`register-shader:${signature.id}`);
		},
		supportsStorageBuffers: () => true,
		runProgramPasses: async (): Promise<
			Array<{ id: string; bytes: Uint8Array; frameIndex: number }>
		> => {
			requireSession("runProgramPasses");
			events.push("run-program-passes");
			return [];
		},
		resetProgramResources: (namespace?: string | null) => {
			// Cold resets are no-ops; a live session still reports failures.
			if (!initialized) return;
			events.push(`reset-program-resources:${namespace ?? ""}`);
		},
		resetExportFrameSurface: () => {
			if (!initialized) return;
			events.push("reset-export-surface");
		},
		releaseExportFrame: () => {
			if (!initialized) return;
			events.push("release-export-frame");
		},
		releaseTexture: (id: string) => {
			requireSession("releaseTexture");
			events.push(`release-texture:${id}`);
		},
		releaseIndependentFrameSurface: (surfaceId: string) => {
			if (!initialized) return;
			events.push(`release-independent:${surfaceId}`);
		},
		releaseGpuScopes: () => {
			if (!initialized) return;
			events.push("release-gpu-scopes");
		},
		releaseScopeTap: () => {
			if (!initialized) return;
			events.push("release-scope-tap");
		},
	};
};

const testCanvas = () =>
	({ width: 0, height: 0 }) as unknown as OffscreenCanvas;

const frame = (width = 64, height = 36): FrameDescriptor => ({
	width,
	height,
	clear: { color: [0, 0, 0, 1] },
	items: [],
	time: 0,
});

const videoTexture = (id: string): VideoFrameTextureDescriptor => ({
	kind: "video-frame",
	id,
	source: { displayWidth: 4, displayHeight: 4 } as VideoFrame,
	width: 4,
	height: 4,
});

test("promotes only the exact borrowed decoder frame and releases the staging id", () => {
	const gpu = createGpuStub();
	const textures = new Map<string, VideoFrame>();
	const compositor = new WasmCompositor(
		{
			...gpu,
			uploadVideoFrameTexture: ({
				id,
				source,
			}: VideoFrameTextureDescriptor) => {
				textures.set(id, source);
				gpu.events.push(`upload:${id}`);
			},
			promoteVideoFrameTexture: (preparedId, renderId) => {
				const prepared = textures.get(preparedId);
				if (!prepared) return false;
				const current = textures.get(renderId);
				if (current) textures.set(preparedId, current);
				else textures.delete(preparedId);
				textures.set(renderId, prepared);
				gpu.events.push(`promote:${renderId}`);
				return true;
			},
			releaseTexture: (id) => {
				textures.delete(id);
			},
		},
		testCanvas(),
	);
	const current = videoTexture("front");
	const next = videoTexture("front");
	const captured = videoTexture("preview-ahead:front");
	compositor.ensureInitialized({ width: 64, height: 36 });
	compositor.syncTextures([current]);
	compositor.syncTextures(
		[
			{
				...captured,
				preparedFor: { id: next.id, source: next.source },
			},
		],
		false,
	);

	// Rendering the previous sample leaves the staging texture isolated.
	compositor.syncTextures([current]);
	expect(textures.get(current.id)).toBe(current.source);
	expect(textures.get(captured.id)).toBe(captured.source);
	compositor.syncTextures([next]);
	expect(textures.get(next.id)).toBe(captured.source);
	expect(gpu.events.filter((event) => event === "upload:front")).toHaveLength(
		1,
	);

	const replacement = videoTexture("front");
	compositor.syncTextures([replacement]);
	expect(textures.get(next.id)).toBe(replacement.source);
	compositor.syncTextures([]);
	expect(textures.size).toBe(0);
});

test("reuploads an X5 frame when its correction changes after prefetch", () => {
	const gpu = createGpuStub();
	const uploads: Array<boolean | undefined> = [];
	const compositor = new WasmCompositor(
		{
			...gpu,
			uploadVideoFrameTexture: (upload: VideoFrameTextureDescriptor) => {
				uploads.push(upload.restoreSourceGamma22);
			},
			promoteVideoFrameTexture: () => {
				throw new Error("Cannot promote an uncorrected texture for X5");
			},
		},
		testCanvas(),
	);
	const source = {
		displayWidth: 4,
		displayHeight: 4,
		format: "NV12",
		colorSpace: {
			fullRange: true,
			matrix: "bt709",
			primaries: "bt709",
			transfer: null,
		},
	} as VideoFrame;
	const current = { ...videoTexture("front"), source };
	const corrected = { ...current, restoreSourceGamma22: true };
	compositor.ensureInitialized({ width: 64, height: 36 });
	compositor.syncTextures([current]);
	compositor.syncTextures(
		[
			{
				...current,
				id: "preview-ahead:front",
				preparedFor: { id: current.id, source },
			},
		],
		false,
	);
	compositor.syncTextures([corrected]);
	compositor.syncTextures([corrected]);
	expect(uploads).toEqual([undefined, undefined, true]);
});

test("a trapped compositor cannot export or rebuild a session; disposal skips poisoned WASM", async () => {
	const stub = createGpuStub();
	stub.renderFrame = () => {
		throw new WebAssembly.RuntimeError("GPU allocation panic");
	};
	const compositor = new WasmCompositor(stub, testCanvas());
	compositor.ensureInitialized({ width: 64, height: 36 });
	expect(() => compositor.render(frame())).toThrow("GPU allocation panic");
	expect(compositor.getLastRenderedFrame()).toBeNull();
	expect(() => compositor.render(frame())).toThrow("GPU allocation panic");
	await expect(
		compositor.beginExport({ width: 64, height: 36 }),
	).rejects.toThrow("GPU allocation panic");
	await expect(compositor.releaseSessionResources()).rejects.toThrow(
		"GPU allocation panic",
	);
	const second = new WasmCompositor(stub, testCanvas());
	expect(() => second.ensureInitialized({ width: 64, height: 36 })).toThrow(
		"GPU allocation panic",
	);
	await compositor.dispose();
	await compositor.dispose();
	expect(stub.events.filter((event) => event.startsWith("release"))).toEqual(
		[],
	);
});

test("a recoverable render failure is retried instead of cached as a presentation", () => {
	const stub = createGpuStub();
	let attempts = 0;
	stub.renderFrame = () => {
		attempts++;
		if (attempts === 1) throw new Error("MissingTexture");
	};
	const compositor = new WasmCompositor(stub, testCanvas());
	compositor.ensureInitialized({ width: 64, height: 36 });
	expect(() => compositor.render(frame())).toThrow("MissingTexture");
	expect(compositor.getLastRenderedFrame()).toBeNull();
	expect(compositor.render(frame())).toBe(true);
	expect(attempts).toBe(2);
});

const registerTestShader = (id: string, onProgramPass?: true) => {
	const featureId = `test-session-release-${id}`;
	injectionDispatcher.register({
		featureId,
		point: "render.shaderRegister",
		handle: () => [{ id, wgslSource: "@fragment fn main() {}", onProgramPass }],
	});
	return () => injectionDispatcher.unregisterFeature(featureId);
};

beforeEach(() => {
	injectionDispatcher.unregisterFeature("test-session-release-shader");
});

test("program-only shaders register at the first matching submission per GPU session", async () => {
	const stub = createGpuStub();
	const compositor = new WasmCompositor(stub, testCanvas());
	const unregister = registerTestShader("on-demand", true);
	const submission: ProgramPassSubmission = {
		instanceKey: "instance",
		frameIndex: 1,
		sourceTextureId: "source",
		sourceWidth: 64,
		sourceHeight: 36,
		passes: [{ shader: "on-demand" }],
	};
	const registered = () =>
		stub.events.filter((event) => event === "register-shader:on-demand").length;
	try {
		compositor.ensureInitialized({ width: 64, height: 36 });
		compositor.render(frame());
		await compositor.runProgramPasses({ ...submission, passes: [] });
		expect(registered()).toBe(0);
		await compositor.runProgramPasses(submission);
		await compositor.runProgramPasses(submission);
		expect(registered()).toBe(1);
		await compositor.releaseSessionResources();
		compositor.ensureInitialized({ width: 64, height: 36 });
		expect(registered()).toBe(1);
		await compositor.runProgramPasses(submission);
		expect(registered()).toBe(2);
	} finally {
		unregister();
	}
});

test("a released session re-registers shaders and runs program passes on the same canvas", async () => {
	const stub = createGpuStub();
	const compositor = new WasmCompositor(stub, testCanvas());
	const unregister = registerTestShader("shader");
	try {
		compositor.ensureInitialized({ width: 640, height: 360 });
		const canvas = compositor.getSurfaceCanvas();
		expect(stub.events).toContain("register-shader:shader");

		await compositor.releaseSessionResources();
		expect(stub.isInitialized()).toBe(false);
		expect(stub.events).toContain("release-compositor");

		// Re-initialization must land on the canvas the host already mounted.
		compositor.ensureInitialized({ width: 640, height: 360 });
		expect(stub.isInitialized()).toBe(true);
		expect(compositor.getSurfaceCanvas()).toBe(canvas);

		const submission: ProgramPassSubmission = {
			instanceKey: "instance",
			frameIndex: 1,
			sourceTextureId: "source",
			sourceWidth: 64,
			sourceHeight: 36,
			passes: [],
		};
		await compositor.runProgramPasses(submission);
		expect(stub.events).toContain("run-program-passes");
		// The JS shader cache was cleared with the session, so the provider
		// program is registered again on the fresh runtime.
		const registrations = stub.events.filter(
			(event) => event === "register-shader:shader",
		);
		expect(registrations).toHaveLength(2);
	} finally {
		unregister();
	}
});

test("release waits for an in-flight readback mapping before dropping the runtime", async () => {
	const stub = createGpuStub();
	const readbackGate = Promise.withResolvers<void>();
	stub.runProgramPasses = async () => {
		expect(stub.isInitialized()).toBe(true);
		stub.events.push("readback-start");
		await readbackGate.promise;
		stub.events.push("readback-map-complete");
		return [{ id: "tap", bytes: new Uint8Array([1, 2, 3, 4]), frameIndex: 3 }];
	};
	const compositor = new WasmCompositor(stub, testCanvas());
	compositor.ensureInitialized({ width: 64, height: 36 });

	const pendingReadback = compositor.runProgramPasses({
		instanceKey: "clip",
		frameIndex: 3,
		sourceTextureId: "source",
		sourceWidth: 64,
		sourceHeight: 36,
		passes: [],
	});
	const pendingRelease = compositor.releaseSessionResources();
	await Promise.resolve();
	expect(stub.events).not.toContain("release-compositor");
	expect(stub.isInitialized()).toBe(true);

	readbackGate.resolve();
	const readbacks = await pendingReadback;
	await pendingRelease;

	expect(readbacks).toHaveLength(1);
	expect(readbacks[0]?.bytes).toEqual(new Uint8Array([1, 2, 3, 4]));
	expect(stub.events.indexOf("readback-map-complete")).toBeLessThan(
		stub.events.indexOf("release-compositor"),
	);
	expect(stub.isInitialized()).toBe(false);
});

test("release is repeatable and keeps the compositor usable", async () => {
	const stub = createGpuStub();
	const compositor = new WasmCompositor(stub, testCanvas());
	compositor.ensureInitialized({ width: 32, height: 18 });
	compositor.syncTextures([videoTexture("clip-a")]);

	await compositor.releaseSessionResources();
	expect(compositor.getLastRenderedFrame()).toBeNull();

	stub.events.length = 0;
	await compositor.releaseSessionResources();
	await compositor.releaseSessionResources();
	expect(stub.events).toEqual(["release-compositor", "release-compositor"]);

	compositor.ensureInitialized({ width: 32, height: 18 });
	expect(compositor.render(frame(32, 18), null)).toBe(true);
	expect(stub.events).toContain("render-frame");
	// The frame cache was cleared, so the next frame re-uploads its source.
	expect(compositor.render(frame(32, 18), [videoTexture("clip-a")])).toBe(true);
	expect(stub.events).toContain("upload:clip-a");
});

test("release before initialization does not throw and does not initialize", async () => {
	const stub = createGpuStub();
	const compositor = new WasmCompositor(stub, testCanvas());

	await compositor.releaseSessionResources();
	expect(stub.events).toEqual(["release-compositor"]);
	expect(stub.isInitialized()).toBe(false);

	compositor.resetProgramResources();

	compositor.ensureInitialized({ width: 16, height: 9 });
	expect(stub.events).toContain("init-offscreen:16x9");
});

test("release fails loudly when the bindings lack releaseCompositor", async () => {
	const stub = createGpuStub();
	// Simulate a bundle built before the session release export existed.
	Reflect.deleteProperty(stub, "releaseCompositor");
	const compositor = new WasmCompositor(stub, testCanvas());
	compositor.ensureInitialized({ width: 8, height: 8 });

	await expect(compositor.releaseSessionResources()).rejects.toThrow(
		"rebuild the WASM package",
	);
	// Nothing was released behind the caller's back.
	expect(stub.isInitialized()).toBe(true);
});

test("defers compute and onProgramPass shaders until referenced by a rendered frame", () => {
	const stub = createGpuStub();
	const compositor = new WasmCompositor(stub, testCanvas());
	const featureId = "test-wasm-deferred-frame-shaders";
	injectionDispatcher.register({
		featureId,
		point: "render.shaderRegister",
		handle: () => [
			{
				id: "deferred-compute",
				wgslSource: "@compute @workgroup_size(1) fn main() {}",
				stage: "compute",
			},
			{
				id: "deferred-globe-pass",
				wgslSource: "@fragment fn main() {}",
				onProgramPass: true,
			},
		],
	});
	try {
		compositor.ensureInitialized({ width: 64, height: 36 });
		expect(
			stub.events.filter((event) => event.startsWith("register-shader:")),
		).toEqual([]);

		compositor.render(frame());
		expect(
			stub.events.filter((event) => event.startsWith("register-shader:")),
		).toEqual([]);

		const frameWithDeferred: FrameDescriptor = {
			...frame(),
			time: 1,
			items: [
				{
					type: "layer",
					textureId: "front",
					transform: {
						centerX: 32,
						centerY: 18,
						width: 64,
						height: 36,
						rotationDegrees: 0,
						flipX: false,
						flipY: false,
					},
					opacity: 1,
					blendMode: "normal",
					preTransformPasses: [{ shader: "deferred-compute", uniforms: {} }],
					effectPassGroups: [],
					globe: {
						source: {
							type: "layer",
							textureId: "globe-src",
							transform: {
								centerX: 32,
								centerY: 18,
								width: 64,
								height: 36,
								rotationDegrees: 0,
								flipX: false,
								flipY: false,
							},
							opacity: 1,
							blendMode: "normal",
							effectPassGroups: [
								[{ shader: "deferred-globe-pass", uniforms: {} }],
							],
						},
						sourceKey: "globe",
						observerQuaternion: [1, 0, 0, 0],
						viewRotation: [1, 0, 0, 0, 1, 0, 0, 0, 1],
						fov: 90,
						distortion: 0,
						aspect: 1,
						zoom: 1,
					},
				},
			],
		};
		compositor.render(frameWithDeferred);
		expect(
			stub.events.filter((event) => event.startsWith("register-shader:")),
		).toEqual([
			"register-shader:deferred-compute",
			"register-shader:deferred-globe-pass",
		]);
	} finally {
		injectionDispatcher.unregisterFeature(featureId);
	}
});

test("deduplicates concurrent WASM GPU initializations and retries cleanly after failure", async () => {
	let calls = 0;
	let gate = Promise.withResolvers<void>();
	let shouldFail = true;
	const initializeGpu = async () => {
		calls += 1;
		await gate.promise;
		if (shouldFail) throw new Error("transient adapter failure");
	};
	const stub = { ...createGpuStub(), initializeGpu };
	const compositor = new WasmCompositor(stub, testCanvas());

	const first = initializeWasmGpuOnce(initializeGpu);
	const second = compositor.ensureGpuReady();
	expect(calls).toBe(1);
	const settled = Promise.allSettled([first, second]);
	gate.resolve();
	const [firstResult, secondResult] = await settled;
	expect(firstResult.status).toBe("rejected");
	expect(secondResult.status).toBe("rejected");
	if (firstResult.status === "rejected") {
		expect(String(firstResult.reason)).toContain("transient adapter failure");
	}
	if (secondResult.status === "rejected") {
		expect(String(secondResult.reason)).toContain("transient adapter failure");
	}

	shouldFail = false;
	gate = Promise.withResolvers<void>();
	const retryFirst = initializeWasmGpuOnce(initializeGpu);
	const retrySecond = compositor.ensureGpuReady();
	expect(calls).toBe(2);
	gate.resolve();
	await Promise.all([retryFirst, retrySecond]);
});

test("shared WASM runtime handoff re-initializes the fallback compositor for independent thumbnails across repeated surface cycles", async () => {
	const originalCreateImageBitmap = Object.getOwnPropertyDescriptor(
		globalThis,
		"createImageBitmap",
	);
	const originalOffscreenCanvas = Object.getOwnPropertyDescriptor(
		globalThis,
		"OffscreenCanvas",
	);
	class StubOffscreenCanvas {
		constructor(
			public width: number,
			public height: number,
		) {}
		getContext() {
			return {
				clearRect() {},
				drawImage() {},
			};
		}
	}
	Object.defineProperty(globalThis, "OffscreenCanvas", {
		configurable: true,
		value: StubOffscreenCanvas,
	});
	Object.defineProperty(globalThis, "createImageBitmap", {
		configurable: true,
		value: async (
			source: { width: number; height: number },
			options?: ImageBitmapOptions,
		) =>
			({
				width: options?.resizeWidth ?? source.width,
				height: options?.resizeHeight ?? source.height,
				close() {},
			}) as ImageBitmap,
	});
	const base = createGpuStub();
	const textures = new Set<string>();
	const shaders = new Set<string>();
	const stub = {
		...base,
		initCompositorOffscreen(
			canvas: OffscreenCanvas,
			width: number,
			height: number,
		) {
			textures.clear();
			shaders.clear();
			base.initCompositorOffscreen(canvas, width, height);
		},
		releaseCompositor() {
			textures.clear();
			shaders.clear();
			base.releaseCompositor();
		},
		registerPluginShader(signature: { id: string }) {
			base.registerPluginShader(signature);
			shaders.add(signature.id);
		},
		uploadTexture(upload: { id: string }) {
			base.uploadTexture(upload);
			textures.add(upload.id);
		},
		releaseTexture(id: string) {
			base.releaseTexture(id);
			textures.delete(id);
		},
		async renderIndependentFrameSurface(options: {
			frame: FrameDescriptor;
			surfaceId: string;
		}) {
			if (!base.isInitialized()) {
				throw new Error(
					"Compositor is not initialized. Call initCompositor() first.",
				);
			}
			if (!shaders.has("panorama-direct-test")) {
				throw new Error("Missing plugin shader panorama-direct-test");
			}
			const layer = options.frame.items[0];
			if (!layer || layer.type !== "layer" || !textures.has(layer.textureId)) {
				throw new Error("Missing uploaded thumbnail texture");
			}
			return new StubOffscreenCanvas(
				options.frame.width,
				options.frame.height,
			) as unknown as OffscreenCanvas;
		},
	};
	const unregister = registerTestShader("panorama-direct-test");
	const fallback = new WasmCompositor(stub, testCanvas());
	const thumbnailFrame = (time: number): FrameDescriptor => ({
		width: 192,
		height: 96,
		clear: { color: [0, 0, 0, 1] },
		time,
		items: [
			{
				type: "layer",
				textureId: "thumb-front",
				transform: {
					centerX: 96,
					centerY: 48,
					width: 192,
					height: 96,
					rotationDegrees: 0,
					flipX: false,
					flipY: false,
				},
				opacity: 1,
				blendMode: "normal",
				preTransformPasses: [{ shader: "panorama-direct-test", uniforms: {} }],
				effectPassGroups: [],
				masks: [],
			},
		],
	});
	const thumbnailTexture = (hash: string) => ({
		kind: "external" as const,
		id: "thumb-front",
		source: new StubOffscreenCanvas(64, 64) as unknown as OffscreenCanvas,
		width: 64,
		height: 64,
		contentHash: hash,
	});
	try {
		// Cycle 1 (Native decode): fallback compositor owns the shared runtime.
		const first = await fallback.renderIndependentBitmap(
			thumbnailFrame(0),
			[thumbnailTexture("0")],
			{ namespace: "__thumbnail:1:", width: 192, height: 96 },
		);
		expect(first).toMatchObject({ width: 192, height: 96 });
		fallback.releaseIndependentNamespace("__thumbnail:1:");

		// Switch Native -> Web -> Native twice.
		for (let cycle = 2; cycle <= 3; cycle++) {
			const surface = new WasmCompositor(stub, testCanvas());
			surface.ensureInitialized({ width: 640, height: 360 });
			expect(surface.render(frame(640, 360))).toBe(true);
			await surface.dispose();
			expect(base.isInitialized()).toBe(false);

			const bitmap = await fallback.renderIndependentBitmap(
				thumbnailFrame(cycle),
				[thumbnailTexture(String(cycle))],
				{ namespace: `__thumbnail:${cycle}:`, width: 192, height: 96 },
			);
			expect(bitmap).toMatchObject({ width: 192, height: 96 });
			expect(base.isInitialized()).toBe(true);
			fallback.releaseIndependentNamespace(`__thumbnail:${cycle}:`);
		}
	} finally {
		unregister();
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
	}
});

test("disposing a displaced WasmCompositor does not release its successor's live runtime", async () => {
	const stub = createGpuStub();
	const first = new WasmCompositor(stub, testCanvas());
	first.ensureInitialized({ width: 64, height: 36 });
	first.syncTextures([videoTexture("first-clip")]);

	const second = new WasmCompositor(stub, testCanvas());
	second.ensureInitialized({ width: 128, height: 72 });
	second.syncTextures([videoTexture("second-clip")]);
	stub.events.length = 0;

	first.releaseGpuScopes();
	first.releaseReadbackTap();
	first.resetProgramResources("ns");
	first.releaseIndependentNamespace("__thumb:");
	await first.dispose();

	expect(stub.isInitialized()).toBe(true);
	expect(stub.events).toEqual([]);
	expect(second.render(frame(128, 72))).toBe(true);
	expect(stub.events).toEqual(["render-frame"]);
});

test("releasing an independent namespace after another compositor dropped the shared runtime does not throw", async () => {
	const stub = createGpuStub();
	const fallback = new WasmCompositor(stub, testCanvas());
	fallback.ensureInitialized({ width: 64, height: 36 });
	fallback.syncTextures([videoTexture("__thumb:stale:front")]);

	const surface = new WasmCompositor(stub, testCanvas());
	surface.ensureInitialized({ width: 128, height: 72 });
	await surface.dispose();
	expect(stub.isInitialized()).toBe(false);

	expect(() =>
		fallback.releaseIndependentNamespace("__thumb:stale:"),
	).not.toThrow();
});
