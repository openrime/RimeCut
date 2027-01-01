import { afterEach, expect, spyOn, test } from "bun:test";
import type { ProgramPassSubmission } from "@rimecut/api";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { compositionSampler } from "@/lib/status-bar/raf-sampler";
import type {
	FrameDescriptor,
	TextureUploadDescriptor,
} from "@/services/renderer/compositor/types";
import { createPromiseResolvers } from "@/utils/promise";
import { NativeCompositor } from "./native-compositor";
import { PreviewRenderGate } from "@/services/renderer/preview-render-gate";

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

async function createHarness(
	overrideInvokeCommand?: <T>(
		command: string,
		args?: Record<string, unknown>,
	) => Promise<T>,
	options: {
		gpuPresentation?: boolean;
		onPreviewFailure?: (error: unknown) => Promise<void>;
	} = {},
) {
	const presented: number[][] = [];
	const context = {
		createImageData: (width: number, height: number) => ({
			data: new Uint8ClampedArray(width * height * 4),
		}),
		putImageData: (image: { data: Uint8ClampedArray }) => {
			presented.push(Array.from(image.data));
		},
	};
	const canvas = {
		width: 0,
		height: 0,
		getContext: (kind: string) => (kind === "2d" ? context : null),
	};
	const originalDocument = Object.getOwnPropertyDescriptor(
		globalThis,
		"document",
	);
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: { createElement: () => canvas },
	});
	cleanups.push(() => {
		if (originalDocument)
			Object.defineProperty(globalThis, "document", originalDocument);
		else Reflect.deleteProperty(globalThis, "document");
	});
	const renderStarted = createPromiseResolvers<void>();
	const renderResult = createPromiseResolvers<ArrayBuffer>();
	cleanups.push(() =>
		renderResult.resolve(new Uint8Array([255, 0, 0, 255]).buffer),
	);
	const state = {
		nativeDecodePending: false,
		renders: 0,
		commands: [] as string[],
	};
	const compositor = new NativeCompositor({
		gpuPresentation: false,
		...options,
		hasPendingNativeFrames: () => state.nativeDecodePending,
		invokeCommand: async <T>(
			command: string,
			args?: Record<string, unknown>,
		): Promise<T> => {
			state.commands.push(command);
			if (overrideInvokeCommand) return overrideInvokeCommand<T>(command, args);
			let result: unknown = true;
			if (command === "gpu_render_frame") {
				state.renders++;
				renderStarted.resolve();
				result = await renderResult.promise;
			}
			// The generic Tauri boundary erases the fixed response type of each command.
			return result as T;
		},
	});

	await compositor.ensureInitialized({ width: 1, height: 1 });
	const frame: FrameDescriptor = {
		width: 1,
		height: 1,
		clear: { color: [0, 0, 0, 1] },
		items: [
			{
				type: "layer",
				textureId: "front",
				opacity: 1,
				blendMode: "normal",
				transform: {
					centerX: 0.5,
					centerY: 0.5,
					width: 1,
					height: 1,
					rotationDegrees: 0,
					flipX: false,
					flipY: false,
				},
				effectPassGroups: [],
			},
		],
		time: 0,
	};
	const texture: TextureUploadDescriptor = {
		kind: "native-texture",
		id: "front",
		textureId: "video:front:frame",
		width: 1,
		height: 1,
	};
	return {
		compositor,
		frame,
		texture,
		state,
		presented,
		renderStarted,
		renderResult,
	};
}

test("native stream preparation preserves the displayed canvas allocation across source-size initialization", async () => {
	const { compositor } = await createHarness(undefined, {
		gpuPresentation: true,
	});
	const canvas = compositor.getCanvas();
	// The presenter owns physical preview dimensions after its first copy.
	canvas.width = 356;
	canvas.height = 267;
	await compositor.ensureInitialized({ width: 4096, height: 3072 });
	await compositor.ensureInitialized({ width: 4096, height: 3072 });
	expect(canvas.width).toBe(356);
	expect(canvas.height).toBe(267);
});

test("GPU stream failure requests a complete provider recovery without rendering native IDs in WASM", async () => {
	const recovered = createPromiseResolvers<unknown>();
	const failure = new Error("native stream device lost");
	const harness = await createHarness(undefined, {
		gpuPresentation: true,
		onPreviewFailure: async (error) => {
			recovered.resolve(error);
		},
	});
	Reflect.set(harness.compositor, "gpuPresenter", {
		present: async () => {
			throw failure;
		},
	});
	let wasmRenders = 0;
	Reflect.set(harness.compositor, "fallback", {
		render: () => {
			wasmRenders++;
			return true;
		},
	});
	expect(
		await harness.compositor.render(harness.frame, [harness.texture]),
	).toBe(false);
	expect(await recovered.promise).toBe(failure);
	expect(wasmRenders).toBe(0);
	expect(Reflect.get(harness.compositor, "fallbackActive")).toBe(false);
});

test("GPU preview preserves full 1080p and 4K project resolution even when mounted in a small CSS viewport", async () => {
	const presentedFrames: FrameDescriptor[] = [];
	const harness = await createHarness(undefined, { gpuPresentation: true });
	const canvas = harness.compositor.getCanvas() as unknown as Record<
		string,
		unknown
	>;
	canvas.isConnected = true;
	canvas.getBoundingClientRect = () => ({ width: 640, height: 360 });
	const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: { devicePixelRatio: 1 },
	});
	cleanups.push(() => {
		if (originalWindow)
			Object.defineProperty(globalThis, "window", originalWindow);
		else Reflect.deleteProperty(globalThis, "window");
	});
	Reflect.set(harness.compositor, "gpuPresenter", {
		browserReady: true,
		present: async (submitted: FrameDescriptor) => {
			presentedFrames.push(submitted);
			return true;
		},
	});
	await harness.compositor.ensureInitialized({ width: 1920, height: 1080 });
	const hdFrame: FrameDescriptor = {
		...harness.frame,
		width: 1920,
		height: 1080,
		items: [
			{
				...(harness.frame.items[0] as Extract<
					FrameDescriptor["items"][number],
					{ type: "layer" }
				>),
				transform: {
					centerX: 960,
					centerY: 540,
					width: 1920,
					height: 1080,
					rotationDegrees: 0,
					flipX: false,
					flipY: false,
				},
			},
		],
	};
	expect(await harness.compositor.render(hdFrame, [harness.texture])).toBe(
		true,
	);
	expect(presentedFrames[0]?.width).toBe(1920);
	expect(presentedFrames[0]?.height).toBe(1080);

	await harness.compositor.ensureInitialized({ width: 3840, height: 2160 });
	const uhdFrame: FrameDescriptor = {
		...hdFrame,
		width: 3840,
		height: 2160,
		time: 1,
		items: [
			{
				...(hdFrame.items[0] as Extract<
					FrameDescriptor["items"][number],
					{ type: "layer" }
				>),
				transform: {
					centerX: 1920,
					centerY: 1080,
					width: 3840,
					height: 2160,
					rotationDegrees: 0,
					flipX: false,
					flipY: false,
				},
			},
		],
	};
	expect(await harness.compositor.render(uhdFrame, [harness.texture])).toBe(
		true,
	);
	expect(presentedFrames[1]?.width).toBe(3840);
	expect(presentedFrames[1]?.height).toBe(2160);
});

test("GPU preview caps >4K frames to bounded even dimensions with exact per-axis transform scaling", async () => {
	const presentedFrames: FrameDescriptor[] = [];
	const harness = await createHarness(undefined, { gpuPresentation: true });
	Reflect.set(harness.compositor, "gpuPresenter", {
		browserReady: true,
		present: async (submitted: FrameDescriptor) => {
			presentedFrames.push(submitted);
			return true;
		},
	});
	const hugeFrame: FrameDescriptor = {
		...harness.frame,
		width: 7680,
		height: 3840,
		items: [
			{
				...(harness.frame.items[0] as Extract<
					FrameDescriptor["items"][number],
					{ type: "layer" }
				>),
				transform: {
					centerX: 3840,
					centerY: 1920,
					width: 7680,
					height: 3840,
					rotationDegrees: 0,
					flipX: false,
					flipY: false,
				},
			},
		],
	};
	expect(await harness.compositor.render(hugeFrame, [harness.texture])).toBe(
		true,
	);
	expect(presentedFrames[0]?.width).toBe(4096);
	expect(presentedFrames[0]?.height).toBe(2048);
	expect((presentedFrames[0]?.width ?? 0) % 2).toBe(0);
	expect((presentedFrames[0]?.height ?? 0) % 2).toBe(0);

	// 6000x4000 scales to 4096x2730 (rounded to even height). Transform axes
	// must follow the actual rounded output dimensions so fullscreen layers stay
	// exact for the compositor's direct opaque-video fast path.
	const nonEvenRatioFrame: FrameDescriptor = {
		...hugeFrame,
		width: 6000,
		height: 4000,
		time: 1,
		items: [
			{
				...(hugeFrame.items[0] as Extract<
					FrameDescriptor["items"][number],
					{ type: "layer" }
				>),
				transform: {
					centerX: 3000,
					centerY: 2000,
					width: 6000,
					height: 4000,
					rotationDegrees: 0,
					flipX: false,
					flipY: false,
				},
			},
		],
	};
	expect(
		await harness.compositor.render(nonEvenRatioFrame, [harness.texture]),
	).toBe(true);
	expect(presentedFrames[1]?.width).toBe(4096);
	expect(presentedFrames[1]?.height).toBe(2730);
	const scaledLayer = presentedFrames[1]?.items[0];
	if (scaledLayer?.type !== "layer") throw new Error("expected scaled layer");
	expect(scaledLayer.transform.width).toBeCloseTo(4096, 6);
	expect(scaledLayer.transform.height).toBeCloseTo(2730, 6);
	expect(scaledLayer.transform.centerX).toBeCloseTo(2048, 6);
	expect(scaledLayer.transform.centerY).toBeCloseTo(1365, 6);
});

test("GPU presentation uploads 4K rendered overlays without downscaling to 2048 while readback keeps the 2048 frame cap", async () => {
	const uploadedHeaders: Array<Record<string, string>> = [];
	const readbackFrames: FrameDescriptor[] = [];
	const harness = await createHarness(
		async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
			if (command === "gpu_render_frame") {
				const submitted = args?.frame as FrameDescriptor;
				readbackFrames.push(submitted);
				return new Uint8Array(submitted.width * submitted.height * 4)
					.buffer as T;
			}
			return true as T;
		},
		{ gpuPresentation: false },
	);
	// Even after ensureInitialized with 1x1, a 4K readback frame derives its
	// 2048 cap directly from its own dimensions.
	const uhdReadback: FrameDescriptor = {
		...harness.frame,
		width: 3840,
		height: 2160,
	};
	expect(await harness.compositor.render(uhdReadback, [harness.texture])).toBe(
		true,
	);
	expect(readbackFrames[0]?.width).toBe(2048);
	expect(readbackFrames[0]?.height).toBe(1152);

	const gpuCanvasContext = {
		clearRect: () => {},
		drawImage: () => {},
		scale: () => {},
		getImageData: (_x: number, _y: number, width: number, height: number) => ({
			data: new Uint8ClampedArray(width * height * 4),
		}),
	};
	const originalDocument = Object.getOwnPropertyDescriptor(
		globalThis,
		"document",
	);
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: {
			createElement: () => ({
				width: 0,
				height: 0,
				getContext: () => gpuCanvasContext,
			}),
		},
	});
	cleanups.push(() => {
		if (originalDocument)
			Object.defineProperty(globalThis, "document", originalDocument);
		else Reflect.deleteProperty(globalThis, "document");
	});
	const gpuCompositor = new NativeCompositor({
		gpuPresentation: true,
		invokeCommand: (async <T>(
			command: string,
			_args?: unknown,
			options?: { headers?: Record<string, string> },
		): Promise<T> => {
			if (command === "gpu_upload_texture_bin" && options?.headers) {
				uploadedHeaders.push(options.headers);
			}
			return true as T;
		}) as never,
	});
	await gpuCompositor.ensureInitialized({ width: 3840, height: 2160 });
	Reflect.set(gpuCompositor, "gpuPresenter", {
		browserReady: true,
		present: async () => true,
	});
	const rendered4k: TextureUploadDescriptor = {
		kind: "rendered",
		id: "text-4k",
		contentHash: "hash-4k",
		width: 3840,
		height: 2160,
		draw: () => {},
	};
	expect(
		await gpuCompositor.render(
			{ ...harness.frame, width: 3840, height: 2160 },
			[rendered4k],
		),
	).toBe(true);
	expect(uploadedHeaders[0]?.["x-width"]).toBe("3840");
	expect(uploadedHeaders[0]?.["x-height"]).toBe("2160");
});

test("native submission hands off preparation before its browser delivery settles", async () => {
	const browser = createPromiseResolvers<void>();
	const submitted = createPromiseResolvers<void>();
	const gate = new PreviewRenderGate();
	const lease = gate.begin(3);
	if (!lease) throw new Error("missing preview owner");
	const harness = await createHarness(undefined, { gpuPresentation: true });
	Reflect.set(harness.compositor, "gpuPresenter", {
		browserReady: true,
		present: async (_frame: FrameDescriptor, onSubmitted?: () => void) => {
			onSubmitted?.();
			submitted.resolve();
			await browser.promise;
			return true;
		},
	});
	let done = false;
	const rendering = Promise.resolve(
		harness.compositor.render(harness.frame, [harness.texture], () =>
			gate.handoff(lease),
		),
	).then((value) => {
		done = true;
		return value;
	});
	await submitted.promise;
	expect(done).toBe(false);
	expect(gate.begin(3)).not.toBeNull();
	browser.resolve();
	expect(await rendering).toBe(true);
	gate.release(lease);
});

test("drains pending native publications, suspends preview video cache, and trims transient pools across export ownership", async () => {
	const harness = await createHarness();
	let suspended = false;
	const releaseCalls: Array<{ suspend?: boolean } | undefined> = [];
	let resumeCalls = 0;
	harness.compositor.bindPreviewVideoCache({
		hasPendingSeek: () => false,
		isSuspended: () => suspended,
		async releaseAll(options) {
			releaseCalls.push(options);
			if (options?.suspend) suspended = true;
		},
		resumeSessions() {
			resumeCalls += 1;
			suspended = false;
		},
	});
	cleanups.push(() => {
		harness.compositor.bindPreviewVideoCache(null);
	});

	await harness.compositor.beginExport({ width: 1, height: 1 });
	expect(harness.state.commands).toContain("gpu_drain_native_publications");
	expect(
		harness.state.commands.filter((cmd) => cmd === "gpu_trim_transient_pools"),
	).toHaveLength(1);
	expect(releaseCalls).toEqual([{ suspend: true }]);
	expect(suspended).toBe(true);

	harness.compositor.endExport();
	await Promise.resolve();
	expect(
		harness.state.commands.filter((cmd) => cmd === "gpu_trim_transient_pools"),
	).toHaveLength(2);
	expect(resumeCalls).toBe(1);
	expect(suspended).toBe(false);

	// Already-suspended preview cache (e.g. codec switch) stays suspended across export.
	suspended = true;
	await harness.compositor.beginExport({ width: 1, height: 1 });
	expect(releaseCalls).toHaveLength(1);
	harness.compositor.endExport();
	expect(resumeCalls).toBe(1);
	expect(suspended).toBe(true);
});

test("queued native render retains the submitted source slot when another preparation changes the mapping", async () => {
	let submitted: FrameDescriptor | undefined;
	const harness = await createHarness(
		async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
			if (command === "gpu_render_frame") {
				submitted = args?.frame as FrameDescriptor;
				return new Uint8Array([255, 0, 0, 255]).buffer as T;
			}
			return true as T;
		},
	);
	const first = harness.compositor.render(harness.frame, [harness.texture]);
	if (harness.texture.kind !== "native-texture")
		throw new Error("expected native source");
	harness.compositor.syncTextures(
		[{ ...harness.texture, textureId: "video:replacement:frame" }],
		false,
	);
	expect(await first).toBe(true);
	expect(submitted?.items[0]?.type).toBe("layer");
	const item = submitted?.items[0];
	if (item?.type !== "layer")
		throw new Error("expected a submitted source layer");
	expect(item.textureId).toBe(harness.texture.textureId);
});

test("holds the presented image while native decoders are replacing a paired texture", async () => {
	const harness = await createHarness();
	const initialRender = harness.compositor.render(harness.frame, [
		harness.texture,
	]);
	await harness.renderStarted.promise;
	harness.renderResult.resolve(new Uint8Array([255, 0, 0, 255]).buffer);
	expect(await initialRender).toBe(true);
	await harness.compositor.waitForLogicalIdle();
	harness.state.nativeDecodePending = true;
	const textures = [harness.texture];
	const nextFrame = { ...harness.frame, time: 1 };
	expect(harness.compositor.render(nextFrame, textures)).toBe(false);
	expect(harness.state.renders).toBe(1);
	expect(harness.presented).toEqual([[255, 0, 0, 255]]);
	expect(textures).toEqual([]);
	harness.state.nativeDecodePending = false;
	expect(await harness.compositor.render(nextFrame, [harness.texture])).toBe(
		true,
	);
	expect(harness.state.renders).toBe(2);
});

test("Windows keeps presenting the held frame while the next decode is pending", async () => {
	const original = Object.getOwnPropertyDescriptor(
		globalThis,
		"__TAURI_PLATFORM__",
	);
	Object.defineProperty(globalThis, "__TAURI_PLATFORM__", {
		configurable: true,
		value: "windows",
	});
	cleanups.push(() => {
		if (original)
			Object.defineProperty(globalThis, "__TAURI_PLATFORM__", original);
		else Reflect.deleteProperty(globalThis, "__TAURI_PLATFORM__");
	});
	const harness = await createHarness();
	const initialRender = harness.compositor.render(harness.frame, [
		harness.texture,
	]);
	await harness.renderStarted.promise;
	harness.renderResult.resolve(new Uint8Array([255, 0, 0, 255]).buffer);
	expect(await initialRender).toBe(true);
	await harness.compositor.waitForLogicalIdle();
	harness.state.nativeDecodePending = true;
	const nextFrame = { ...harness.frame, time: 1 };
	expect(await harness.compositor.render(nextFrame, [harness.texture])).toBe(
		true,
	);
	expect(harness.state.renders).toBe(2);
});

test("applies preview backpressure until the native render and presentation settle", async () => {
	const harness = await createHarness();
	expect(harness.compositor.isLogicalQueueFull()).toBe(false);
	const render = harness.compositor.render(harness.frame, [harness.texture]);
	await harness.renderStarted.promise;
	expect(harness.compositor.isLogicalQueueFull()).toBe(true);
	harness.renderResult.resolve(new Uint8Array([0, 255, 0, 255]).buffer);
	expect(await render).toBe(true);
	await harness.compositor.waitForLogicalIdle();
	expect(harness.compositor.isLogicalQueueFull()).toBe(false);
	expect(harness.presented).toEqual([[0, 255, 0, 255]]);
});

for (const platform of ["macos", "android", "web"]) {
	test(`${platform} retains its existing native queue clock barrier`, async () => {
		const original = Object.getOwnPropertyDescriptor(
			globalThis,
			"__TAURI_PLATFORM__",
		);
		Object.defineProperty(globalThis, "__TAURI_PLATFORM__", {
			configurable: true,
			value: platform,
		});
		cleanups.push(() => {
			if (original)
				Object.defineProperty(globalThis, "__TAURI_PLATFORM__", original);
			else Reflect.deleteProperty(globalThis, "__TAURI_PLATFORM__");
		});
		const harness = await createHarness();
		const render = harness.compositor.render(harness.frame, [harness.texture]);
		await harness.renderStarted.promise;
		expect(harness.compositor.isLogicalQueueFull()).toBe(true);
		expect(harness.compositor.isLogicalBlockingActive()).toBe(true);
		harness.renderResult.resolve(new Uint8Array([0, 255, 0, 255]).buffer);
		expect(await render).toBe(true);
	});
}

test("republishes the host GPU session when the runtime went away", async () => {
	const canvas = {
		width: 0,
		height: 0,
		getContext: () => ({ putImageData: () => {} }),
	} as unknown as HTMLCanvasElement;
	const originalDocument = Object.getOwnPropertyDescriptor(
		globalThis,
		"document",
	);
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: { createElement: () => canvas },
	});
	cleanups.push(() => {
		if (originalDocument)
			Object.defineProperty(globalThis, "document", originalDocument);
		else Reflect.deleteProperty(globalThis, "document");
	});
	const commands: string[] = [];
	let probed = 0;
	const compositor = new NativeCompositor({
		// The host answers `gpu_init` but its published session is already gone
		// (a rejected shader program used to clear the runtime). The decode
		// texture callback then fails until the session is published again.
		invokeCommand: (async <T>(command: string): Promise<T> => {
			commands.push(command);
			if (command === "gpu_runtime_epoch") {
				probed++;
				return (probed === 1 ? 0 : 1) as unknown as T;
			}
			return true as unknown as T;
		}) as never,
	});

	await compositor.ensureGpuReady();

	expect(commands.filter((command) => command === "gpu_init")).toHaveLength(2);
	expect(probed).toBe(2);
	expect(compositor.getCanvas()).toBe(canvas);
});

function emptyReadbackPacket(): ArrayBuffer {
	const metadata = new TextEncoder().encode("[]");
	const bytes = new Uint8Array(8 + metadata.length);
	bytes.set([82, 67, 82, 49], 0);
	new DataView(bytes.buffer).setUint32(4, metadata.length, true);
	bytes.set(metadata, 8);
	return bytes.buffer;
}

const releasePassSubmission: ProgramPassSubmission = {
	instanceKey: "main/clip",
	frameIndex: 4,
	sourceTextureId: "front",
	sourceWidth: 1,
	sourceHeight: 1,
	passes: [],
};

test("native compositor shares lazy shader registration across concurrent submissions", async () => {
	const featureId = "test-native-program-shader";
	injectionDispatcher.register({
		featureId,
		point: "render.shaderRegister",
		handle: () => [
			{
				id: "lazy-compute",
				wgslSource: "@compute @workgroup_size(1) fn main() {}",
				stage: "compute",
				onProgramPass: true,
			},
		],
	});
	cleanups.push(() => injectionDispatcher.unregisterFeature(featureId));
	const registration = Promise.withResolvers<void>();
	const harness = await createHarness(
		async <T>(command: string): Promise<T> => {
			if (command === "gpu_register_shader") await registration.promise;
			if (command === "gpu_run_program_passes")
				return emptyReadbackPacket() as T;
			return true as T;
		},
	);
	const commands = harness.state.commands;
	expect(commands).not.toContain("gpu_register_shader");
	const submission = {
		...releasePassSubmission,
		passes: [{ shader: "lazy-compute" }],
	};
	const first = harness.compositor.runProgramPasses(submission);
	const second = harness.compositor.runProgramPasses(submission);
	await Promise.resolve();
	expect(
		commands.filter((command) => command === "gpu_register_shader"),
	).toHaveLength(1);
	expect(commands).not.toContain("gpu_run_program_passes");
	registration.resolve();
	await Promise.all([first, second]);
	expect(
		commands.filter((command) => command === "gpu_run_program_passes"),
	).toHaveLength(2);
});

test("session release drains in-flight program passes before dropping host resources", async () => {
	const passGate = Promise.withResolvers<void>();
	const harness = await createHarness(
		async <T>(command: string): Promise<T> => {
			if (command === "gpu_run_program_passes") {
				await passGate.promise;
				return emptyReadbackPacket() as unknown as T;
			}
			if (command === "gpu_release_session_resources") return undefined as T;
			return true as unknown as T;
		},
	);

	const passes = harness.compositor.runProgramPasses(releasePassSubmission);
	for (let tick = 0; tick < 10; tick++) {
		if (harness.state.commands.includes("gpu_run_program_passes")) break;
		await Promise.resolve();
	}
	expect(harness.state.commands).toContain("gpu_run_program_passes");

	let released = false;
	const release = harness.compositor.releaseSessionResources().then(() => {
		released = true;
	});
	await Promise.resolve();
	expect(released).toBe(false);
	expect(harness.state.commands).not.toContain("gpu_release_session_resources");

	passGate.resolve();
	await passes;
	await release;

	expect(released).toBe(true);
	expect(harness.state.commands).toContain("gpu_release_session_resources");
	// The JS-side frame/upload bookkeeping is gone, so a re-activation uploads
	// fresh textures instead of trusting ids the host no longer owns.
	expect(harness.compositor.getLastRenderedFrame()).toBeNull();
});

test("snapshot correlates private mapping keys and freezes JS sampling metadata", async () => {
	const gate = Promise.withResolvers<void>();
	const harness = await createHarness(
		async <T>(command: string): Promise<T> => {
			if (command === "gpu_texture_snapshot") {
				await gate.promise;
				return {
					requestId: "sample-1",
					epoch: 1,
					runtimeAvailable: true,
					sampledAtMs: 1,
					limit: 128,
					possiblyTruncated: false,
					entries: [],
				} as T;
			}
			return true as T;
		},
	);
	const textures = Array.from(
		{ length: 130 },
		(_, index): TextureUploadDescriptor => ({
			kind: "native-texture",
			id: `logical-${index}`,
			textureId: `private-media-${index}`,
			width: 1,
			height: 1,
		}),
	);
	harness.compositor.syncTextures(textures, false);
	const pending = harness.compositor.diagnosticTextureSnapshot("sample-1");
	harness.compositor.syncTextures([], false);
	gate.resolve();
	const snapshot = await pending;
	expect(snapshot.js.entries).toHaveLength(128);
	expect(snapshot.js.possiblyTruncated).toBe(true);
	expect(JSON.stringify(snapshot)).not.toContain("private-media");
	expect(JSON.stringify(snapshot)).not.toContain("logical-");
});

test("program submission preserves typed native failures without retrying", async () => {
	const failure = {
		code: "missing-texture",
		message: "changed text",
		textureId: "video:front:frame",
		epoch: 7,
		retryable: false,
	};
	let calls = 0;
	const harness = await createHarness(
		async <T>(command: string): Promise<T> => {
			if (command === "gpu_run_program_passes") {
				calls++;
				throw failure;
			}
			return true as T;
		},
	);
	await expect(
		harness.compositor.runProgramPasses(releasePassSubmission),
	).rejects.toMatchObject(failure);
	expect(calls).toBe(1);
});

test("session release refuses while export owns the compositor", async () => {
	const harness = await createHarness(
		async <T>(command: string): Promise<T> => {
			if (command === "gpu_release_session_resources") return undefined as T;
			return true as unknown as T;
		},
	);
	await harness.compositor.beginExport({ width: 1, height: 1 });

	await expect(harness.compositor.releaseSessionResources()).rejects.toThrow(
		/export/,
	);
	expect(harness.state.commands).not.toContain("gpu_release_session_resources");

	harness.compositor.endExport();
});

test("registers plugin shaders discovered after GPU initialization before rendering frames", async () => {
	const registeredShaders: string[] = [];
	const order: string[] = [];
	const harness = await createHarness(
		async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
			if (command === "gpu_register_shader") {
				const id = (args?.signature as { id?: string } | undefined)?.id ?? "";
				registeredShaders.push(id);
				order.push(`register:${id}`);
				return undefined as T;
			}
			if (command === "gpu_render_frame") {
				order.push("render");
				return new Uint8Array([0, 128, 255, 255]).buffer as T;
			}
			return true as T;
		},
	);
	expect(registeredShaders).toEqual([]);

	const featureId = "late-gyro-stabilizer-shader";
	injectionDispatcher.register({
		featureId,
		point: "render.shaderRegister",
		handle: () => [
			{
				id: "plugin:gyro_stabilizer",
				wgslSource:
					"@fragment fn fs_main() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }",
				requiresStorage: true,
			},
		],
	});
	cleanups.push(() => injectionDispatcher.unregisterFeature(featureId));

	expect(
		await harness.compositor.render(harness.frame, [harness.texture]),
	).toBe(true);
	expect(
		await harness.compositor.render({ ...harness.frame, time: 1 }, [
			harness.texture,
		]),
	).toBe(true);
	expect(registeredShaders).toEqual(["plugin:gyro_stabilizer"]);
	expect(order).toEqual([
		"register:plugin:gyro_stabilizer",
		"render",
		"render",
	]);
});

test("defers compute shaders at startup and registers them when referenced by frame preTransformPasses", async () => {
	const featureId = "test-deferred-compute-frame-shader";
	injectionDispatcher.register({
		featureId,
		point: "render.shaderRegister",
		handle: () => [
			{
				id: "plugin:temporal_compute",
				wgslSource: "@compute @workgroup_size(1) fn main() {}",
				stage: "compute",
			},
		],
	});
	cleanups.push(() => injectionDispatcher.unregisterFeature(featureId));
	const registeredShaders: string[] = [];
	const order: string[] = [];
	const harness = await createHarness(
		async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
			if (command === "gpu_register_shader") {
				const id = (args?.signature as { id?: string } | undefined)?.id ?? "";
				registeredShaders.push(id);
				order.push(`register:${id}`);
				return undefined as T;
			}
			if (command === "gpu_render_frame") {
				order.push("render");
				return new Uint8Array([0, 128, 255, 255]).buffer as T;
			}
			return true as T;
		},
	);
	expect(registeredShaders).toEqual([]);

	// Plain frame without compute pass must not trigger compute shader registration.
	expect(
		await harness.compositor.render(harness.frame, [harness.texture]),
	).toBe(true);
	expect(registeredShaders).toEqual([]);

	const baseLayer = harness.frame.items[0];
	if (!baseLayer || baseLayer.type !== "layer") {
		throw new Error("expected a layer item");
	}
	const frameWithCompute: FrameDescriptor = {
		...harness.frame,
		time: 1,
		items: [
			{
				...baseLayer,
				preTransformPasses: [
					{ shader: "plugin:temporal_compute", uniforms: {} },
				],
			},
		],
	};
	expect(
		await harness.compositor.render(frameWithCompute, [harness.texture]),
	).toBe(true);
	expect(
		await harness.compositor.render({ ...frameWithCompute, time: 2 }, [
			harness.texture,
		]),
	).toBe(true);
	expect(registeredShaders).toEqual(["plugin:temporal_compute"]);
	expect(order).toEqual([
		"render",
		"register:plugin:temporal_compute",
		"render",
		"render",
	]);
});

test("registers multiple eager fragment shaders concurrently", async () => {
	const featureId = "test-concurrent-fragment-shaders";
	injectionDispatcher.register({
		featureId,
		point: "render.shaderRegister",
		handle: () => [
			{
				id: "plugin:frag_a",
				wgslSource:
					"@fragment fn fs_a() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }",
			},
			{
				id: "plugin:frag_b",
				wgslSource:
					"@fragment fn fs_b() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }",
			},
		],
	});
	cleanups.push(() => injectionDispatcher.unregisterFeature(featureId));
	const inFlight = new Set<string>();
	let maxConcurrent = 0;
	const gates = new Map<
		string,
		ReturnType<typeof createPromiseResolvers<void>>
	>();
	const bothStarted = createPromiseResolvers<void>();
	const harnessPromise = createHarness(
		async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
			if (command === "gpu_register_shader") {
				const id = (args?.signature as { id?: string } | undefined)?.id ?? "";
				inFlight.add(id);
				maxConcurrent = Math.max(maxConcurrent, inFlight.size);
				const gate = createPromiseResolvers<void>();
				gates.set(id, gate);
				if (inFlight.size === 2) bothStarted.resolve();
				await gate.promise;
				inFlight.delete(id);
				return undefined as T;
			}
			return true as T;
		},
	);
	await bothStarted.promise;
	expect(maxConcurrent).toBe(2);
	for (const gate of gates.values()) gate.resolve();
	await harnessPromise;
});

test("ensurePreviewTransport overlaps fallback GPU init with gpu_init and reuses captured WebGPU device", async () => {
	const canvas = {
		width: 0,
		height: 0,
		getContext: (kind: string) =>
			kind === "webgpu"
				? { configure: () => {}, getCurrentTexture: () => ({}) }
				: null,
	} as unknown as HTMLCanvasElement;
	const originalDocument = Object.getOwnPropertyDescriptor(
		globalThis,
		"document",
	);
	const originalNavigator = Object.getOwnPropertyDescriptor(
		globalThis,
		"navigator",
	);
	const originalChrome = Object.getOwnPropertyDescriptor(globalThis, "chrome");
	const originalProcessor = Object.getOwnPropertyDescriptor(
		globalThis,
		"MediaStreamTrackProcessor",
	);
	let requestAdapterCalls = 0;
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: { createElement: () => canvas },
	});
	Object.defineProperty(globalThis, "navigator", {
		configurable: true,
		value: {
			gpu: {
				requestAdapter: async () => {
					requestAdapterCalls++;
					return null;
				},
			},
		},
	});
	Object.defineProperty(globalThis, "chrome", {
		configurable: true,
		value: { webview: { getTextureStream: async () => ({}) } },
	});
	Object.defineProperty(globalThis, "MediaStreamTrackProcessor", {
		configurable: true,
		value: function MockProcessor() {},
	});
	cleanups.push(() => {
		if (originalDocument)
			Object.defineProperty(globalThis, "document", originalDocument);
		else Reflect.deleteProperty(globalThis, "document");
		if (originalNavigator)
			Object.defineProperty(globalThis, "navigator", originalNavigator);
		else Reflect.deleteProperty(globalThis, "navigator");
		if (originalChrome)
			Object.defineProperty(globalThis, "chrome", originalChrome);
		else Reflect.deleteProperty(globalThis, "chrome");
		if (originalProcessor)
			Object.defineProperty(
				globalThis,
				"MediaStreamTrackProcessor",
				originalProcessor,
			);
		else Reflect.deleteProperty(globalThis, "MediaStreamTrackProcessor");
	});

	const gpuInitGate = createPromiseResolvers<void>();
	const fallbackGate = createPromiseResolvers<void>();
	let fallbackStartedBeforeGpuInitResolved = false;
	let gpuInitResolved = false;
	const capturedDevice = { queue: {} } as unknown as GPUDevice;
	const fallback = {
		ensureGpuReady: async () => {
			fallbackStartedBeforeGpuInitResolved = !gpuInitResolved;
			await fallbackGate.promise;
		},
		getProgramWebGpuInterop: () => ({
			device: capturedDevice,
			buffer: () => undefined,
		}),
	};
	const compositor = new NativeCompositor({
		gpuPresentation: true,
		fallback: fallback as never,
		invokeCommand: (async <T>(command: string): Promise<T> => {
			if (command === "gpu_init") {
				await gpuInitGate.promise;
				gpuInitResolved = true;
				return true as T;
			}
			if (command === "gpu_runtime_epoch") return 1 as T;
			if (command === "gpu_preview_stream_open")
				return { streamId: "stream-1", epoch: 1 } as T;
			return true as T;
		}) as never,
	});

	const transport = compositor.ensurePreviewTransport();
	await Promise.resolve();
	expect(fallbackStartedBeforeGpuInitResolved).toBe(true);
	gpuInitGate.resolve();
	fallbackGate.resolve();
	await transport;
	expect(requestAdapterCalls).toBe(0);
});

test("skips redundant native compositions when timestamped native-texture state and visual frame are unchanged", async () => {
	let presentedCount = 0;
	const tickSpy = spyOn(compositionSampler, "tick");
	cleanups.push(() => tickSpy.mockRestore());

	const harness = await createHarness(undefined, { gpuPresentation: true });
	Reflect.set(harness.compositor, "gpuPresenter", {
		browserReady: true,
		present: async () => {
			presentedCount++;
			return true;
		},
	});

	const nativeTex = (
		overrides: Partial<
			Extract<TextureUploadDescriptor, { kind: "native-texture" }>
		> = {},
	): TextureUploadDescriptor => ({
		kind: "native-texture",
		id: "front",
		textureId: "video:front:frame:0",
		sourceTimestampSeconds: 0,
		width: 1920,
		height: 1080,
		...overrides,
	});

	// 1. First 60 Hz tick of a 30 fps frame at PTS 0.0 renders and ticks Composition once.
	expect(
		await harness.compositor.render(
			{ ...harness.frame, time: 0, frameIndex: 1 },
			[nativeTex({ sourceTimestampSeconds: 0 })],
		),
	).toBe(true);
	expect(presentedCount).toBe(1);
	expect(tickSpy).toHaveBeenCalledTimes(1);

	// 2. Second 60 Hz tick holding the exact same decoded native picture
	//    (advancing playhead time & frameIndex, no shader passes) short-circuits
	//    without a duplicate GPU composition or compositionSampler.tick().
	expect(
		await harness.compositor.render(
			{ ...harness.frame, time: 1 / 60, frameIndex: 2 },
			[nativeTex({ sourceTimestampSeconds: 0 })],
		),
	).toBe(true);
	expect(presentedCount).toBe(1);
	expect(tickSpy).toHaveBeenCalledTimes(1);

	// 3. Reusing the same slot textureId with a new sourceTimestampSeconds renders once.
	expect(
		await harness.compositor.render(
			{ ...harness.frame, time: 1 / 30, frameIndex: 3 },
			[nativeTex({ sourceTimestampSeconds: 1 / 30 })],
		),
	).toBe(true);
	expect(presentedCount).toBe(2);
	expect(tickSpy).toHaveBeenCalledTimes(2);

	// 4. Repeat of PTS 1/30 short-circuits again.
	expect(
		await harness.compositor.render(
			{ ...harness.frame, time: 1 / 20, frameIndex: 4 },
			[nativeTex({ sourceTimestampSeconds: 1 / 30 })],
		),
	).toBe(true);
	expect(presentedCount).toBe(2);
	expect(tickSpy).toHaveBeenCalledTimes(2);

	// 5. Changing textureId, width, or height triggers a new composition.
	expect(
		await harness.compositor.render(
			{ ...harness.frame, time: 1 / 20, frameIndex: 5 },
			[
				nativeTex({
					textureId: "video:front:frame:1",
					sourceTimestampSeconds: 1 / 30,
				}),
			],
		),
	).toBe(true);
	expect(presentedCount).toBe(3);

	expect(
		await harness.compositor.render(
			{ ...harness.frame, time: 1 / 20, frameIndex: 6 },
			[
				nativeTex({
					textureId: "video:front:frame:1",
					sourceTimestampSeconds: 1 / 30,
					width: 1280,
					height: 720,
				}),
			],
		),
	).toBe(true);
	expect(presentedCount).toBe(4);

	// 6. Explicit renderLastFrame() and out-of-band texture release still redraw.
	expect(await harness.compositor.renderLastFrame()).toBe(true);
	expect(presentedCount).toBe(5);
	harness.compositor.syncTextures([], true);
	expect(
		await harness.compositor.render(
			{ ...harness.frame, time: 1 / 20, frameIndex: 7 },
			[
				nativeTex({
					textureId: "video:front:frame:1",
					sourceTimestampSeconds: 1 / 30,
					width: 1280,
					height: 720,
				}),
			],
		),
	).toBe(true);
	expect(presentedCount).toBe(6);
	expect(tickSpy).toHaveBeenCalledTimes(6);
});

test("re-renders native-texture frames without sourceTimestampSeconds and time-dependent shader passes", async () => {
	let presentedCount = 0;
	const harness = await createHarness(undefined, { gpuPresentation: true });
	Reflect.set(harness.compositor, "gpuPresenter", {
		browserReady: true,
		present: async () => {
			presentedCount++;
			return true;
		},
	});

	// Without sourceTimestampSeconds, a mutable slot cannot be proven unchanged.
	expect(
		await harness.compositor.render(harness.frame, [harness.texture]),
	).toBe(true);
	expect(
		await harness.compositor.render(harness.frame, [harness.texture]),
	).toBe(true);
	expect(presentedCount).toBe(2);

	const baseLayer = harness.frame.items[0];
	if (!baseLayer || baseLayer.type !== "layer") {
		throw new Error("expected a layer item");
	}
	const timedTex: TextureUploadDescriptor = {
		kind: "native-texture",
		id: "front",
		textureId: "video:front:frame:0",
		sourceTimestampSeconds: 0,
		width: 1,
		height: 1,
	};
	const effectFrame: FrameDescriptor = {
		...harness.frame,
		items: [
			{
				...baseLayer,
				effectPassGroups: [[{ shader: "film_grain", uniforms: {} }]],
			},
		],
	};

	// Shader passes may read u.time: advancing frame.time must re-render,
	// while repeating the exact same frame.time + texture short-circuits.
	expect(
		await harness.compositor.render(
			{ ...effectFrame, time: 0, frameIndex: 10 },
			[timedTex],
		),
	).toBe(true);
	expect(
		await harness.compositor.render(
			{ ...effectFrame, time: 0, frameIndex: 11 },
			[timedTex],
		),
	).toBe(true);
	expect(presentedCount).toBe(3);

	expect(
		await harness.compositor.render(
			{ ...effectFrame, time: 0.5, frameIndex: 12 },
			[timedTex],
		),
	).toBe(true);
	expect(presentedCount).toBe(4);

	// Passes with readbacks must never skip even when time and textures match.
	const readbackFrame: FrameDescriptor = {
		...harness.frame,
		items: [
			{
				...baseLayer,
				preTransformPasses: [
					{
						shader: "plugin:analysis",
						uniforms: {},
						readback: {
							id: "rb-1",
							source: { kind: "frame-source" },
						},
					},
				],
			},
		],
	};
	expect(
		await harness.compositor.render(
			{ ...readbackFrame, time: 0.5, frameIndex: 13 },
			[timedTex],
		),
	).toBe(true);
	expect(
		await harness.compositor.render(
			{ ...readbackFrame, time: 0.5, frameIndex: 14 },
			[timedTex],
		),
	).toBe(true);
	expect(presentedCount).toBe(6);
});

test("drainPreviewSession quiesces in-flight gpu_preview_stream_present before releasing videoCache slots and suppresses preview failure toasts during Native -> WebCodecs teardown", async () => {
	const canvas = {
		width: 16,
		height: 16,
		getContext: (kind: string) =>
			kind === "webgpu"
				? {
						configure: () => {},
						unconfigure: () => {},
						getCurrentTexture: () => ({}),
					}
				: null,
	} as unknown as HTMLCanvasElement;
	const originalDocument = Object.getOwnPropertyDescriptor(
		globalThis,
		"document",
	);
	const originalNavigator = Object.getOwnPropertyDescriptor(
		globalThis,
		"navigator",
	);
	const originalChrome = Object.getOwnPropertyDescriptor(globalThis, "chrome");
	const originalProcessor = Object.getOwnPropertyDescriptor(
		globalThis,
		"MediaStreamTrackProcessor",
	);
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: { createElement: () => canvas },
	});
	Object.defineProperty(globalThis, "navigator", {
		configurable: true,
		value: {
			gpu: {
				getPreferredCanvasFormat: () => "bgra8unorm",
			},
		},
	});
	Object.defineProperty(globalThis, "chrome", {
		configurable: true,
		value: {
			webview: {
				getTextureStream: async () => ({
					getVideoTracks: () => [{ stop: () => {} }],
					getTracks: () => [{ stop: () => {} }],
				}),
			},
		},
	});
	Object.defineProperty(globalThis, "MediaStreamTrackProcessor", {
		configurable: true,
		value: function MockProcessor() {
			return {
				readable: {
					getReader: () => ({
						read: () => new Promise(() => {}),
						cancel: async () => {},
					}),
				},
			};
		},
	});
	cleanups.push(() => {
		if (originalDocument)
			Object.defineProperty(globalThis, "document", originalDocument);
		else Reflect.deleteProperty(globalThis, "document");
		if (originalNavigator)
			Object.defineProperty(globalThis, "navigator", originalNavigator);
		else Reflect.deleteProperty(globalThis, "navigator");
		if (originalChrome)
			Object.defineProperty(globalThis, "chrome", originalChrome);
		else Reflect.deleteProperty(globalThis, "chrome");
		if (originalProcessor)
			Object.defineProperty(
				globalThis,
				"MediaStreamTrackProcessor",
				originalProcessor,
			);
		else Reflect.deleteProperty(globalThis, "MediaStreamTrackProcessor");
	});

	const slotId = "video:clip-1::scene/occ@9:frame:0";
	const liveSlots = new Set<string>([slotId]);
	const presentStarted = createPromiseResolvers<void>();
	const presentFinish = createPromiseResolvers<void>();
	const previewFailures: unknown[] = [];
	const capturedDevice = {
		queue: {
			copyExternalImageToTexture: () => {},
			onSubmittedWorkDone: async () => {},
		},
	} as unknown as GPUDevice;
	const fallback = {
		ensureGpuReady: async () => {},
		getProgramWebGpuInterop: () => ({
			device: capturedDevice,
			buffer: () => undefined,
		}),
	};

	const compositor = new NativeCompositor({
		gpuPresentation: true,
		fallback: fallback as never,
		onPreviewFailure: async (error) => {
			previewFailures.push(error);
		},
		invokeCommand: (async <T>(
			command: string,
			args?: Record<string, unknown>,
		): Promise<T> => {
			if (command === "gpu_init") return true as T;
			if (command === "gpu_runtime_epoch") return 1 as T;
			if (command === "gpu_supports_storage_buffers") return true as T;
			if (command === "gpu_preview_stream_open")
				return { streamId: "stream-1", epoch: 1 } as T;
			if (command === "gpu_preview_stream_present") {
				const frame = args?.frame as FrameDescriptor;
				const layer = frame.items[0];
				if (layer?.type === "layer" && !liveSlots.has(layer.textureId)) {
					throw new Error(`Texture '${layer.textureId}' is not available`);
				}
				presentStarted.resolve();
				await presentFinish.promise;
				if (layer?.type === "layer" && !liveSlots.has(layer.textureId)) {
					throw new Error(`Texture '${layer.textureId}' is not available`);
				}
				return {
					ready: true,
					sequence: args?.sequence as number,
					epoch: 1,
				} as T;
			}
			return true as T;
		}) as never,
	});

	let suspended = false;
	let releaseCalls = 0;
	const previewCache = {
		hasPendingSeek: () => false,
		isSuspended: () => suspended,
		async releaseAll(options?: { suspend?: boolean }) {
			releaseCalls += 1;
			if (options?.suspend) suspended = true;
			liveSlots.delete(slotId);
		},
		resumeSessions() {
			suspended = false;
		},
	};
	compositor.bindPreviewVideoCache(previewCache);
	await compositor.ensurePreviewTransport();

	const frame: FrameDescriptor = {
		width: 16,
		height: 16,
		clear: { color: [0, 0, 0, 1] },
		items: [
			{
				type: "layer",
				textureId: "video:occ",
				opacity: 1,
				blendMode: "normal",
				transform: {
					centerX: 8,
					centerY: 8,
					width: 16,
					height: 16,
					rotationDegrees: 0,
					flipX: false,
					flipY: false,
				},
				preTransformPasses: [],
				effectPassGroups: [],
			},
		],
		time: 0,
	};
	const nativeTexture: TextureUploadDescriptor = {
		kind: "native-texture",
		id: "video:occ",
		textureId: slotId,
		width: 16,
		height: 16,
	};

	const inFlightRender = Promise.resolve(
		compositor.render(frame, [nativeTexture]),
	);
	await presentStarted.promise;

	// Start draining while `gpu_preview_stream_present` is still in flight.
	const draining = compositor.drainPreviewSession(previewCache);
	await Promise.resolve();
	// `videoCache.releaseAll` MUST wait until the in-flight present finishes so
	// `:frame:0` is not deleted out from under `gpu_preview_stream_present`.
	expect(releaseCalls).toBe(0);
	expect(liveSlots.has(slotId)).toBe(true);

	// Trailing main-thread rAF renders arriving before `router.confirmDecodeSelection("web")`
	// (including placeholder fallbacks after cache suspension) must short-circuit.
	const placeholder: TextureUploadDescriptor = {
		kind: "placeholder",
		id: "video:occ",
		source: {} as CanvasImageSource,
		width: 16,
		height: 16,
	};
	expect(compositor.render({ ...frame, time: 1 }, [placeholder])).toBe(false);
	expect(compositor.renderLastFrame()).toBe(false);

	presentFinish.resolve();
	await draining;
	await inFlightRender;

	expect(releaseCalls).toBe(1);
	expect(suspended).toBe(true);
	expect(liveSlots.has(slotId)).toBe(false);
	expect(previewFailures).toEqual([]);

	// Even after `releaseSessionResources()` completes, preview stays gated until
	// a subsequent Native decode activation explicitly calls `resumePreviewSession`.
	compositor.bindPreviewVideoCache(null);
	await compositor.releaseSessionResources();
	expect(compositor.render({ ...frame, time: 2 }, [nativeTexture])).toBe(false);
	expect(previewFailures).toEqual([]);

	// Switching back to Native re-opens preview rendering cleanly.
	const nextSlotId = "video:clip-1::scene/occ@10:frame:0";
	liveSlots.add(nextSlotId);
	previewCache.resumeSessions();
	await compositor.resumePreviewSession(previewCache);
	await compositor.ensurePreviewTransport();
	expect(
		await compositor.render({ ...frame, time: 3 }, [
			{ ...nativeTexture, textureId: nextSlotId },
		]),
	).toBe(true);
	expect(previewFailures).toEqual([]);
});

test("runProgramPasses rewrites per-pass auxTextureId aliases alongside submission source and aux texture IDs", async () => {
	let capturedSubmission: ProgramPassSubmission | undefined;
	const harness = await createHarness(
		async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
			if (command === "gpu_run_program_passes") {
				capturedSubmission = args?.submission as ProgramPassSubmission;
				return emptyReadbackPacket() as T;
			}
			return true as T;
		},
	);
	const textures: TextureUploadDescriptor[] = [
		{
			kind: "native-texture",
			id: "__scene:1:video:occ",
			textureId: "video:export-frame:job:occ:frame",
			width: 3840,
			height: 3840,
		},
		{
			kind: "native-texture",
			id: "__scene:1:video:occ:rear",
			textureId: "video:export-frame:job:occ:rear:frame",
			width: 3840,
			height: 3840,
		},
	];
	const submission: ProgramPassSubmission = {
		instanceKey: "occ",
		frameIndex: 4,
		sourceTextureId: "__scene:1:video:occ",
		sourceWidth: 3840,
		sourceHeight: 3840,
		auxTextureId: "__scene:1:video:occ:rear",
		passes: [
			{
				shader: "adaptive-color",
				auxTextureId: "__scene:1:video:occ:rear",
			},
			{
				shader: "adaptive-local",
				auxTextureId: "program-local-aux",
			},
		],
	};

	await harness.compositor.runProgramPasses(submission, textures);

	expect(capturedSubmission).toBeDefined();
	expect(capturedSubmission?.sourceTextureId).toBe(
		"video:export-frame:job:occ:frame",
	);
	expect(capturedSubmission?.auxTextureId).toBe(
		"video:export-frame:job:occ:rear:frame",
	);
	expect(capturedSubmission?.passes[0]?.auxTextureId).toBe(
		"video:export-frame:job:occ:rear:frame",
	);
	expect(capturedSubmission?.passes[1]?.auxTextureId).toBe("program-local-aux");
});

test("renderIndependent and renderExportFrame upload full-resolution non-video textures without preview downscaling caps", async () => {
	const uploadedHeaders: Array<Record<string, string>> = [];
	const canvasContext = {
		clearRect: () => {},
		drawImage: () => {},
		scale: () => {},
		createImageData: (width: number, height: number) => ({
			data: new Uint8ClampedArray(width * height * 4),
		}),
		putImageData: () => {},
		getImageData: (_x: number, _y: number, width: number, height: number) => ({
			data: new Uint8ClampedArray(width * height * 4),
		}),
	};
	const originalDocument = Object.getOwnPropertyDescriptor(
		globalThis,
		"document",
	);
	const originalOffscreen = Object.getOwnPropertyDescriptor(
		globalThis,
		"OffscreenCanvas",
	);
	const originalImageData = Object.getOwnPropertyDescriptor(
		globalThis,
		"ImageData",
	);
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: {
			createElement: () => ({
				width: 0,
				height: 0,
				getContext: () => canvasContext,
			}),
		},
	});
	Object.defineProperty(globalThis, "OffscreenCanvas", {
		configurable: true,
		value: class MockOffscreenCanvas {
			constructor(
				public width: number,
				public height: number,
			) {}
			getContext() {
				return canvasContext;
			}
		},
	});
	Object.defineProperty(globalThis, "ImageData", {
		configurable: true,
		value: class MockImageData {
			constructor(
				public data: Uint8ClampedArray,
				public width: number,
				public height: number,
			) {}
		},
	});
	cleanups.push(() => {
		if (originalDocument)
			Object.defineProperty(globalThis, "document", originalDocument);
		else Reflect.deleteProperty(globalThis, "document");
		if (originalOffscreen)
			Object.defineProperty(globalThis, "OffscreenCanvas", originalOffscreen);
		else Reflect.deleteProperty(globalThis, "OffscreenCanvas");
		if (originalImageData)
			Object.defineProperty(globalThis, "ImageData", originalImageData);
		else Reflect.deleteProperty(globalThis, "ImageData");
	});

	// Desktop CPU readback preview caps preview frames/textures at 2048px,
	// yet independent captures (snapshots/covers) and export frames must retain
	// full authored resolution (e.g. 3840x2160) without stale preview-cache reuse.
	const compositor = new NativeCompositor({
		gpuPresentation: false,
		hasPendingNativeFrames: () => false,
		invokeCommand: (async <T>(
			command: string,
			args?: Record<string, unknown>,
			options?: { headers?: Record<string, string> },
		): Promise<T> => {
			if (command === "gpu_upload_texture_bin" && options?.headers) {
				uploadedHeaders.push(options.headers);
			}
			if (command === "gpu_render_frame") {
				const submitted = args?.frame as FrameDescriptor;
				return new Uint8Array(submitted.width * submitted.height * 4)
					.buffer as T;
			}
			return true as T;
		}) as never,
	});
	await compositor.ensureInitialized({ width: 3840, height: 2160 });

	const rendered4k: TextureUploadDescriptor = {
		kind: "rendered",
		id: "overlay-4k",
		contentHash: "same-content-hash",
		width: 3840,
		height: 2160,
		draw: () => {},
	};
	const frame4k: FrameDescriptor = {
		width: 3840,
		height: 2160,
		clear: { color: [0, 0, 0, 1] },
		items: [
			{
				type: "layer",
				textureId: "overlay-4k",
				opacity: 1,
				blendMode: "normal",
				transform: {
					centerX: 1920,
					centerY: 1080,
					width: 3840,
					height: 2160,
					rotationDegrees: 0,
					flipX: false,
					flipY: false,
				},
				effectPassGroups: [],
			},
		],
		time: 0,
	};

	// 1. Preview render caps the readback texture upload at 2048x1152.
	expect(await compositor.render(frame4k, [rendered4k])).toBe(true);
	expect(uploadedHeaders[0]?.["x-width"]).toBe("2048");
	expect(uploadedHeaders[0]?.["x-height"]).toBe("1152");

	// 2. Independent capture uploads the same contentHash at full 3840x2160.
	const independent = await compositor.renderIndependent(frame4k, [rendered4k]);
	expect(independent).not.toBeNull();
	expect(uploadedHeaders[1]?.["x-width"]).toBe("3840");
	expect(uploadedHeaders[1]?.["x-height"]).toBe("2160");

	// 3. Export frame also uploads at full 3840x2160 instead of reusing the 2048px preview cache.
	await compositor.beginExport({ width: 3840, height: 2160 });
	try {
		const exported = await compositor.renderExportFrame(frame4k, [rendered4k]);
		expect(exported.canvas.width).toBe(3840);
		expect(exported.canvas.height).toBe(2160);
		expect(uploadedHeaders[2]?.["x-width"]).toBe("3840");
		expect(uploadedHeaders[2]?.["x-height"]).toBe("2160");
	} finally {
		compositor.endExport();
	}
});

test("declares transport preview limits per presentation mode and platform", async () => {
	const gpuHarness = await createHarness(undefined, { gpuPresentation: true });
	expect(gpuHarness.compositor.getPreviewTransportLimits()).toEqual({
		maxDimension: 4096,
		requireEvenDimensions: true,
	});

	const readbackHarness = await createHarness(undefined, {
		gpuPresentation: false,
	});
	expect(readbackHarness.compositor.getPreviewTransportLimits()).toEqual({
		maxDimension: 2048,
		requireEvenDimensions: false,
	});

	const original = Object.getOwnPropertyDescriptor(
		globalThis,
		"__TAURI_PLATFORM__",
	);
	Object.defineProperty(globalThis, "__TAURI_PLATFORM__", {
		configurable: true,
		value: "android",
	});
	cleanups.push(() => {
		if (original)
			Object.defineProperty(globalThis, "__TAURI_PLATFORM__", original);
		else Reflect.deleteProperty(globalThis, "__TAURI_PLATFORM__");
	});
	expect(readbackHarness.compositor.getPreviewTransportLimits()).toEqual({
		maxDimension: 512,
		requireEvenDimensions: false,
	});
});

test("deduplicates repeat ticks for time-invariant plugin shaders while re-rendering time-dependent effects", async () => {
	const featureId = "native-time-invariant-shader-test";
	injectionDispatcher.register({
		featureId,
		point: "render.shaderRegister",
		handle: () => [
			{
				id: "plugin:pano-static",
				wgslSource:
					"@fragment fn fs_main() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }",
			},
		],
	});
	cleanups.push(() => injectionDispatcher.unregisterFeature(featureId));

	let renderCount = 0;
	const harness = await createHarness(
		async <T>(command: string): Promise<T> => {
			if (command === "gpu_render_frame") {
				renderCount++;
				return new Uint8Array([0, 255, 0, 255]).buffer as T;
			}
			return true as T;
		},
	);
	const stereoTextures: TextureUploadDescriptor[] = [
		{
			kind: "native-texture",
			id: "front",
			textureId: "video:front:frame:0",
			sourceTimestampSeconds: 0.5,
			width: 1,
			height: 1,
		},
		{
			kind: "native-texture",
			id: "rear",
			textureId: "video:rear:frame:0",
			sourceTimestampSeconds: 0.5,
			width: 1,
			height: 1,
		},
	];
	const makePanoFrame = (
		frameIndex: number,
		time: number,
		shader = "plugin:pano-static",
	): FrameDescriptor => ({
		width: 1,
		height: 1,
		frameIndex,
		time,
		clear: { color: [0, 0, 0, 1] },
		items: [
			{
				type: "layer",
				textureId: "front",
				opacity: 1,
				blendMode: "normal",
				transform: {
					centerX: 0.5,
					centerY: 0.5,
					width: 1,
					height: 1,
					rotationDegrees: 0,
					flipX: false,
					flipY: false,
				},
				preTransformPasses: [{ shader, uniforms: {}, auxTextureId: "rear" }],
				effectPassGroups: [],
			},
		],
	});

	expect(
		await harness.compositor.render(makePanoFrame(1, 0.5), [...stereoTextures]),
	).toBe(true);
	expect(
		await harness.compositor.render(makePanoFrame(2, 0.5 + 1 / 120), [
			...stereoTextures,
		]),
	).toBe(true);
	expect(renderCount).toBe(1);

	// Unregistered built-in procedural effects (e.g. film_grain) remain time-dependent.
	expect(
		await harness.compositor.render(
			makePanoFrame(3, 0.5 + 2 / 120, "film_grain"),
			[...stereoTextures],
		),
	).toBe(true);
	expect(
		await harness.compositor.render(
			makePanoFrame(4, 0.5 + 3 / 120, "film_grain"),
			[...stereoTextures],
		),
	).toBe(true);
	expect(renderCount).toBe(3);
});

test("fuses deferred zero-readback prepare passes into gpu_preview_stream_present, flushes before immediate passes, and preserves frame-preparation-failed attribution", async () => {
	const presentPayloads: Array<Record<string, unknown>> = [];
	const runProgramPayloads: Array<Record<string, unknown>> = [];
	const previewFailures: unknown[] = [];
	let backpressureOnce = true;
	let failNextPresentPrepare = false;

	const harness = await createHarness(
		async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
			if (command === "gpu_run_program_passes") {
				runProgramPayloads.push(args ?? {});
				return emptyReadbackPacket() as T;
			}
			if (command === "gpu_preview_stream_present") {
				presentPayloads.push(args ?? {});
				if (backpressureOnce) {
					backpressureOnce = false;
					return { ready: false, backpressure: true, epoch: 1 } as T;
				}
				if (failNextPresentPrepare) {
					failNextPresentPrepare = false;
					throw {
						code: "frame-preparation-failed",
						message: "prepare source texture missing",
						operation: "gpu_preview_stream_present",
						epoch: 1,
						retryable: false,
					};
				}
				return {
					ready: true,
					sequence: args?.sequence as number,
					epoch: 1,
				} as T;
			}
			return true as T;
		},
		{
			gpuPresentation: true,
			onPreviewFailure: async (error) => {
				previewFailures.push(error);
			},
		},
	);

	// Install a lightweight presenter connected to the compositor's invokeCommand
	// so presentSerialized exercises the real gpu_preview_stream_present protocol.
	const invokeCommand = Reflect.get(harness.compositor, "invokeCommand");
	const mockPresenter = {
		browserReady: true,
		present: async (
			frame: FrameDescriptor,
			onSubmitted?: () => void,
			takePrepareSubmissions?: () => ProgramPassSubmission[],
		) => {
			const prepareSubmissions = takePrepareSubmissions?.() ?? [];
			for (let attempt = 0; attempt < 3; attempt++) {
				const result = await invokeCommand("gpu_preview_stream_present", {
					streamId: "stream-1",
					frame,
					sequence: 1,
					...(prepareSubmissions.length > 0 ? { prepareSubmissions } : {}),
				});
				if (result.ready) {
					onSubmitted?.();
					return true;
				}
			}
			return false;
		},
		dispose: async () => {},
	};
	Reflect.set(harness.compositor, "gpuPresenter", mockPresenter);

	const textures: TextureUploadDescriptor[] = [
		{
			kind: "native-texture",
			id: "__scene:1:front",
			textureId: "video:occ:frame:0",
			sourceTimestampSeconds: 0.1,
			width: 16,
			height: 16,
		},
	];
	const solveSubmission: ProgramPassSubmission = {
		instanceKey: "occ",
		frameIndex: 1,
		sourceTextureId: "__scene:1:front",
		sourceWidth: 16,
		sourceHeight: 16,
		passes: [{ shader: "disflow-solve", namespace: "__scene:1:disflow/1" }],
	};
	const colorSubmission: ProgramPassSubmission = {
		instanceKey: "occ",
		frameIndex: 1,
		sourceTextureId: "__scene:1:front",
		sourceWidth: 16,
		sourceHeight: 16,
		passes: [{ shader: "disflow-color", namespace: "__scene:1:disflow/1" }],
	};
	const discardedPrefetch: ProgramPassSubmission = {
		instanceKey: "occ",
		frameIndex: 2,
		sourceTextureId: "__scene:1:front",
		sourceWidth: 16,
		sourceHeight: 16,
		passes: [
			{ shader: "discarded-prefetch", namespace: "__scene:1:disflow/1" },
		],
	};

	await harness.compositor.runProgramPasses(solveSubmission, textures, {
		deferToNextPresent: true,
	});
	await harness.compositor.runProgramPasses(colorSubmission, textures, {
		deferToNextPresent: true,
	});
	await harness.compositor.runProgramPasses(discardedPrefetch, textures, {
		deferToNextPresent: true,
		shouldDiscard: () => true,
	});

	// Zero gpu_run_program_passes IPCs were sent during prepare.
	expect(runProgramPayloads).toHaveLength(0);

	expect(
		await harness.compositor.render(
			{ ...harness.frame, width: 16, height: 16 },
			textures,
		),
	).toBe(true);
	expect(runProgramPayloads).toHaveLength(0);
	// Backpressure retry preserved prepareSubmissions until ready: true.
	expect(presentPayloads).toHaveLength(2);
	for (const payload of presentPayloads) {
		const fused = payload.prepareSubmissions as ProgramPassSubmission[];
		expect(fused).toHaveLength(2);
		expect(fused[0]?.sourceTextureId).toBe("video:occ:frame:0");
		expect(fused[0]?.passes[0]?.shader).toBe("disflow-solve");
		expect(fused[1]?.passes[0]?.shader).toBe("disflow-color");
	}

	// Deferred submissions flush in FIFO order when an immediate readback submission arrives.
	await harness.compositor.runProgramPasses(solveSubmission, textures, {
		deferToNextPresent: true,
	});
	const readbackSubmission: ProgramPassSubmission = {
		instanceKey: "occ",
		frameIndex: 3,
		sourceTextureId: "__scene:1:front",
		sourceWidth: 16,
		sourceHeight: 16,
		passes: [
			{
				shader: "color-readback",
				readback: {
					id: "rb-1",
					source: { kind: "named", id: "buf" },
					size: 16,
				},
			},
		],
	};
	await harness.compositor.runProgramPasses(readbackSubmission, textures, {
		deferToNextPresent: true,
	});
	expect(runProgramPayloads).toHaveLength(1);
	expect(
		(runProgramPayloads[0]?.priorSubmissions as ProgramPassSubmission[])?.[0]
			?.passes[0]?.shader,
	).toBe("disflow-solve");
	expect(
		(runProgramPayloads[0]?.submission as ProgramPassSubmission)?.passes[0]
			?.shader,
	).toBe("color-readback");

	// A fused prepare failure propagates code: "frame-preparation-failed" to the caller
	// without invoking onPreviewFailure (no Native -> WebCodecs fallback switch),
	// rolls back affected deferred submissions plus any dependent queued work in
	// the same namespace, and leaves unrelated namespaces queued so retrying the
	// same source pair starts cleanly from fresh passes.
	const rolledBack: string[] = [];
	const dependentPrefetch: ProgramPassSubmission = {
		instanceKey: "occ",
		frameIndex: 4,
		sourceTextureId: "__scene:1:front",
		sourceWidth: 16,
		sourceHeight: 16,
		passes: [
			{ shader: "dependent-prefetch", namespace: "__scene:1:disflow/1" },
		],
	};
	const unrelatedSubmission: ProgramPassSubmission = {
		instanceKey: "other-occ",
		frameIndex: 5,
		sourceTextureId: "__scene:1:front",
		sourceWidth: 16,
		sourceHeight: 16,
		passes: [{ shader: "other-provider", namespace: "__scene:1:other/1" }],
	};
	let queueDependentDuringPresent = true;
	const originalPresent = mockPresenter.present;
	mockPresenter.present = async (
		frame,
		onSubmitted,
		takePrepareSubmissions,
	) => {
		const prepareSubmissions = takePrepareSubmissions?.() ?? [];
		if (queueDependentDuringPresent) {
			queueDependentDuringPresent = false;
			// Simulate a concurrent lookahead prefetch and an unrelated provider
			// queueing while the failing fused present is in flight.
			await harness.compositor.runProgramPasses(dependentPrefetch, textures, {
				deferToNextPresent: true,
				onDeferredExecutionFailed: () => {
					rolledBack.push("dependent-prefetch");
				},
			});
			await harness.compositor.runProgramPasses(unrelatedSubmission, textures, {
				deferToNextPresent: true,
				onDeferredExecutionFailed: () => {
					rolledBack.push("unrelated");
				},
			});
		}
		for (let attempt = 0; attempt < 3; attempt++) {
			const result = await invokeCommand("gpu_preview_stream_present", {
				streamId: "stream-1",
				frame,
				sequence: 1,
				...(prepareSubmissions.length > 0 ? { prepareSubmissions } : {}),
			});
			if (result.ready) {
				onSubmitted?.();
				return true;
			}
		}
		return false;
	};

	failNextPresentPrepare = true;
	const rollbackCountBefore = rolledBack.length;
	await harness.compositor.runProgramPasses(solveSubmission, textures, {
		deferToNextPresent: true,
		onDeferredExecutionFailed: async () => {
			rolledBack.push("solve-failed");
			await harness.compositor.resetProgramResources("__scene:1:disflow/1");
		},
	});
	await expect(
		harness.compositor.render(
			{ ...harness.frame, width: 16, height: 16, time: 1 },
			textures,
		),
	).rejects.toMatchObject({
		code: "frame-preparation-failed",
		message: "prepare source texture missing",
	});
	expect(previewFailures).toEqual([]);
	expect(rolledBack.slice(rollbackCountBefore)).toEqual([
		"solve-failed",
		"dependent-prefetch",
	]);

	// Retry the exact same frame after rollback: dependent-prefetch was purged,
	// unrelatedSubmission stayed intact, and the fresh retry submission fuses and presents.
	mockPresenter.present = originalPresent;
	const retrySubmission: ProgramPassSubmission = {
		instanceKey: "occ",
		frameIndex: 6,
		sourceTextureId: "__scene:1:front",
		sourceWidth: 16,
		sourceHeight: 16,
		passes: [
			{ shader: "disflow-retry-cold", namespace: "__scene:1:disflow/2" },
		],
	};
	await harness.compositor.runProgramPasses(retrySubmission, textures, {
		deferToNextPresent: true,
	});
	expect(
		await harness.compositor.render(
			{ ...harness.frame, width: 16, height: 16, time: 1 },
			textures,
		),
	).toBe(true);
	const retryFused = presentPayloads.at(-1)
		?.prepareSubmissions as ProgramPassSubmission[];
	expect(retryFused.map((entry) => entry.passes[0]?.shader)).toEqual([
		"other-provider",
		"disflow-retry-cold",
	]);
	expect(previewFailures).toEqual([]);
});
