import { beforeEach, expect, test } from "bun:test";
import type { ProgramPassSubmission } from "@rimecut/api";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import type { FrameDescriptor, VideoFrameTextureDescriptor } from "../types";
import { coreWasmBindings, WasmCompositor } from "../wasm-compositor";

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
		runProgramPasses: async () => {
			requireSession("runProgramPasses");
			events.push("run-program-passes");
			return [];
		},
		takeFrameReadbacks: async (): Promise<
			Array<{ id: string; bytes: Uint8Array; frameIndex: number }>
		> => {
			// Cold callers get an empty result, exactly like the Rust export.
			if (!initialized) return [];
			events.push("take-readbacks");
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
		releaseIndependentFrameSurface: (surfaceId: string) => {
			if (!initialized) return;
			events.push(`release-independent:${surfaceId}`);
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
	stub.takeFrameReadbacks = async () => {
		expect(stub.isInitialized()).toBe(true);
		stub.events.push("readback-start");
		await readbackGate.promise;
		stub.events.push("readback-map-complete");
		return [{ id: "tap", bytes: new Uint8Array([1, 2, 3, 4]), frameIndex: 3 }];
	};
	const compositor = new WasmCompositor(stub, testCanvas());
	compositor.ensureInitialized({ width: 64, height: 36 });

	const pendingReadback = compositor.takeFrameReadbacks();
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

	// Cold readback and reset calls stay defined as empty/no-op results.
	expect(await compositor.takeFrameReadbacks()).toEqual([]);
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
