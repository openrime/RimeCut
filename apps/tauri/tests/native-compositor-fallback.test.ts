import { describe, expect, mock, spyOn, test } from "bun:test";
import type { FrameDescriptor } from "../../web/src/services/renderer/compositor/types";
import { WasmCompositor } from "../../web/src/services/renderer/compositor/wasm-compositor";
import { NativeCompositor } from "../src/shims/native-compositor";
import { readbackPacket } from "./readback-packet";

const FRAME: FrameDescriptor = {
	width: 16,
	height: 8,
	clear: { color: [0, 0, 0, 1] },
	items: [],
	time: 0,
};

describe("native compositor fallback", () => {
	test("renders independent frames natively until the WASM fallback takes ownership", async () => {
		const fallback = new WasmCompositor();
		const initialize = spyOn(fallback, "ensureInitialized").mockResolvedValue(
			undefined,
		);
		const fallbackRender = spyOn(
			fallback,
			"renderIndependent",
		).mockResolvedValue(null);
		const invokeCommand = mock(async () => {
			throw new Error("native GPU unavailable");
		});
		const compositor = new NativeCompositor({ fallback, invokeCommand });
		const originalDocument = Object.getOwnPropertyDescriptor(
			globalThis,
			"document",
		);
		const originalOffscreen = Object.getOwnPropertyDescriptor(
			globalThis,
			"OffscreenCanvas",
		);
		Object.defineProperty(globalThis, "OffscreenCanvas", {
			configurable: true,
			value: class OffscreenCanvas {},
		});
		Object.defineProperty(globalThis, "document", {
			configurable: true,
			value: {
				createElement: () => ({
					width: 0,
					height: 0,
					getContext: (kind: string) => (kind === "2d" ? {} : null),
				}),
			},
		});
		try {
			// Without an initialized GPU the native path declines the render and
			// must not borrow the WASM fallback's surfaces.
			expect(await compositor.renderIndependent(FRAME, [])).toBeNull();
			expect(fallbackRender).not.toHaveBeenCalled();
			expect(invokeCommand).not.toHaveBeenCalled();

			await compositor.ensureInitialized(FRAME);
			expect(await compositor.renderIndependent(FRAME, [])).toBeNull();
			expect(initialize).toHaveBeenCalledWith({
				width: FRAME.width,
				height: FRAME.height,
			});
			expect(fallbackRender).toHaveBeenCalledWith(FRAME, []);
			expect(invokeCommand).toHaveBeenCalledTimes(1);
		} finally {
			if (originalOffscreen)
				Object.defineProperty(globalThis, "OffscreenCanvas", originalOffscreen);
			else Reflect.deleteProperty(globalThis, "OffscreenCanvas");
			if (originalDocument) {
				Object.defineProperty(globalThis, "document", originalDocument);
			} else {
				Reflect.deleteProperty(globalThis, "document");
			}
			initialize.mockRestore();
			fallbackRender.mockRestore();
		}
	});

	test("hands preview and export ownership to one WASM provider after GPU init fails", async () => {
		const nativeCanvas = {
			width: 0,
			height: 0,
			getContext: () => ({}),
		} as unknown as HTMLCanvasElement;
		const fallbackCanvas = {} as HTMLCanvasElement;
		const calls: string[] = [];
		let exportActive = false;
		const exportCanvas = {} as OffscreenCanvas;
		const lease = {
			canvas: exportCanvas,
			release: mock(() => calls.push("fallback:release-frame")),
		};
		const fallback = {
			ensureInitialized: mock(() => calls.push("fallback:init")),
			getCanvas: mock(() => fallbackCanvas),
			syncTextures: mock(() => calls.push("fallback:sync")),
			render: mock(() => {
				calls.push("fallback:render");
				return !exportActive;
			}),
			invalidateFrameCache: mock(() => calls.push("fallback:invalidate")),
			renderLastFrame: mock(() => true),
			renderIndependent: mock(async () => null),
			beginExport: mock(async () => {
				exportActive = true;
				calls.push("fallback:begin-export");
			}),
			endExport: mock(() => {
				exportActive = false;
				calls.push("fallback:end-export");
			}),
			renderExportFrame: mock(async () => {
				if (!exportActive) throw new Error("Export ownership required");
				calls.push("fallback:export-frame");
				return lease;
			}),
			resetProgramResources: mock(async () =>
				calls.push("fallback:reset-program"),
			),
			getLastRenderedFrame: mock(() => FRAME),
		};
		const invokeCommand = mock(async () => {
			calls.push("native:gpu-init");
			throw new Error("native GPU unavailable");
		});
		const originalDocument = globalThis.document;
		Object.defineProperty(globalThis, "document", {
			configurable: true,
			value: { createElement: () => nativeCanvas },
		});

		try {
			const compositor = new NativeCompositor({
				fallback: fallback as never,
				invokeCommand: invokeCommand as never,
			});
			await compositor.ensureInitialized({
				width: FRAME.width,
				height: FRAME.height,
			});

			expect(compositor.getCanvas()).toBe(fallbackCanvas);
			expect(await compositor.render(FRAME, [])).toBe(true);
			await compositor.beginExport({
				width: FRAME.width,
				height: FRAME.height,
			});
			expect(await compositor.render(FRAME, [])).toBe(false);
			const exported = await compositor.renderExportFrame(FRAME, []);
			expect(exported).toBe(lease);
			expect(exported.canvas).toBe(exportCanvas);
			expect(fallback.renderExportFrame).toHaveBeenCalledWith(FRAME, []);
			exported.release();
			expect(lease.release).toHaveBeenCalledTimes(1);
			compositor.endExport();
			await expect(compositor.renderExportFrame(FRAME, [])).rejects.toThrow(
				"Export ownership required",
			);
			expect(await compositor.render(FRAME, [])).toBe(true);
			await compositor.resetProgramResources("adaptive");
			expect(compositor.getLastRenderedFrame()).toBe(FRAME);
			expect(invokeCommand).toHaveBeenCalledTimes(1);
			expect(calls).toEqual([
				"native:gpu-init",
				"fallback:init",
				"fallback:render",
				"fallback:begin-export",
				"fallback:render",
				"fallback:export-frame",
				"fallback:release-frame",
				"fallback:end-export",
				"fallback:render",
				"fallback:reset-program",
			]);
		} finally {
			Object.defineProperty(globalThis, "document", {
				configurable: true,
				value: originalDocument,
			});
		}
	});

	test("announces the presentation canvas swap when the WASM fallback takes over", async () => {
		const nativeCanvas = {
			width: 0,
			height: 0,
			getContext: () => ({}),
		} as unknown as HTMLCanvasElement;
		const fallbackCanvas = {} as HTMLCanvasElement;
		const fallback = {
			ensureInitialized: mock(() => {}),
			getCanvas: mock(() => fallbackCanvas),
			syncTextures: mock(() => {}),
			render: mock(() => true),
			invalidateFrameCache: mock(() => {}),
			renderLastFrame: mock(() => false),
			renderIndependent: mock(async () => null),
		};
		const invokeCommand = mock(async () => {
			throw new Error("native GPU unavailable");
		});
		const originalDocument = globalThis.document;
		Object.defineProperty(globalThis, "document", {
			configurable: true,
			value: { createElement: () => nativeCanvas },
		});

		try {
			const compositor = new NativeCompositor({
				fallback: fallback as never,
				invokeCommand: invokeCommand as never,
			});
			// The preview appends `getCanvas()` once; the swap signal is the only
			// way it learns the appended element was retired.
			const announced: HTMLCanvasElement[] = [];
			const unsubscribe = compositor.subscribeOutputCanvas(() =>
				announced.push(compositor.getCanvas()),
			);
			await compositor.ensureInitialized({
				width: FRAME.width,
				height: FRAME.height,
			});
			expect(announced).toEqual([fallbackCanvas]);
			// Later rejected frames reuse the same fallback canvas: announcing
			// again would make the preview tear down its attachment every frame.
			await compositor.render(FRAME, []);
			expect(announced).toHaveLength(1);
			unsubscribe();
		} finally {
			Object.defineProperty(globalThis, "document", {
				configurable: true,
				value: originalDocument,
			});
		}
	});

	test("replays the failed native frame through WASM and keeps WASM active", async () => {
		const nativeCanvas = {
			width: 0,
			height: 0,
			getContext: () => ({ putImageData: () => {} }),
		} as unknown as HTMLCanvasElement;
		const fallbackCanvas = {} as HTMLCanvasElement;
		const fallbackRender = mock(() => true);
		const fallback = {
			ensureInitialized: mock(() => {}),
			getCanvas: mock(() => fallbackCanvas),
			syncTextures: mock(() => {}),
			render: fallbackRender,
			invalidateFrameCache: mock(() => {}),
			renderLastFrame: mock(() => false),
			renderIndependent: mock(async () => null),
			beginExport: mock(async () => {}),
			endExport: mock(() => {}),
			resetProgramResources: mock(async () => {}),
			getLastRenderedFrame: mock(() => FRAME),
		};
		const commands: string[] = [];
		const invokeCommand = mock(async (command: string) => {
			commands.push(command);
			if (command === "gpu_init") return true;
			if (command === "gpu_supports_storage_buffers") return true;
			throw new Error("native frame failed");
		});
		const originalDocument = globalThis.document;
		Object.defineProperty(globalThis, "document", {
			configurable: true,
			value: { createElement: () => nativeCanvas },
		});

		try {
			const compositor = new NativeCompositor({
				fallback: fallback as never,
				invokeCommand: invokeCommand as never,
			});
			await compositor.ensureInitialized({
				width: FRAME.width,
				height: FRAME.height,
			});
			expect(await compositor.render(FRAME, [])).toBe(true);
			expect(compositor.getCanvas()).toBe(fallbackCanvas);
			expect(fallbackRender).toHaveBeenCalledTimes(1);
			expect(commands).toEqual([
				"gpu_init",
				"gpu_supports_storage_buffers",
				"gpu_render_frame",
			]);
		} finally {
			Object.defineProperty(globalThis, "document", {
				configurable: true,
				value: originalDocument,
			});
		}
	});

	test("maps native frame readbacks and forwards the program-reset namespace", async () => {
		const nativeCanvas = {
			width: 0,
			height: 0,
			getContext: () => ({ putImageData: () => {} }),
		} as unknown as HTMLCanvasElement;
		const fallback = {
			ensureInitialized: mock(() => {}),
			getCanvas: mock(() => nativeCanvas),
			syncTextures: mock(() => {}),
			render: mock(() => true),
			invalidateFrameCache: mock(() => {}),
			renderLastFrame: mock(() => false),
			renderIndependent: mock(async () => null),
			beginExport: mock(async () => {}),
			endExport: mock(() => {}),
			getLastRenderedFrame: mock(() => FRAME),
		};
		const calls: Array<{ command: string; args: unknown }> = [];
		const invokeCommand = mock(async (command: string, args: unknown) => {
			calls.push({ command, args });
			if (command === "gpu_init") return true;
			if (command === "gpu_supports_storage_buffers") return true;
			if (command === "gpu_run_program_passes") {
				return readbackPacket([
					{
						id: "controlpts",
						bytes: [1, 2, 3, 4, 5, 6, 7, 8],
						frameIndex: 12,
					},
					{
						id: "mesh",
						bytes: [9, 10, 11, 12],
						frameIndex: 13,
						width: 2,
						height: 1,
					},
				]);
			}
			return undefined;
		});
		const originalDocument = globalThis.document;
		Object.defineProperty(globalThis, "document", {
			configurable: true,
			value: { createElement: () => nativeCanvas },
		});

		try {
			const compositor = new NativeCompositor({
				fallback: fallback as never,
				invokeCommand: invokeCommand as never,
			});
			await compositor.ensureInitialized({
				width: FRAME.width,
				height: FRAME.height,
			});
			const readbacks = await compositor.runProgramPasses({
				instanceKey: "clip",
				frameIndex: 12,
				sourceTextureId: "source",
				sourceWidth: FRAME.width,
				sourceHeight: FRAME.height,
				passes: [],
			});
			expect(readbacks).toEqual([
				{
					id: "controlpts",
					bytes: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
					frameIndex: 12,
				},
				{
					id: "mesh",
					bytes: new Uint8Array([9, 10, 11, 12]),
					frameIndex: 13,
					width: 2,
					height: 1,
				},
			]);
			expect(readbacks[0].bytes).toBeInstanceOf(Uint8Array);

			await compositor.resetProgramResources("adaptive");
			expect(calls.at(-1)).toEqual({
				command: "gpu_reset_program_resources",
				args: { namespace: "adaptive" },
			});
		} finally {
			Object.defineProperty(globalThis, "document", {
				configurable: true,
				value: originalDocument,
			});
		}
	});
	test("WASM fallback rejects native-texture handles instead of treating them as pixels", () => {
		const fallback = new WasmCompositor();
		expect(() =>
			fallback.syncTextures([
				{
					kind: "native-texture",
					id: "front",
					textureId: "host-gpu-texture",
					width: 16,
					height: 8,
				},
			]),
		).toThrow("Native textures are unavailable in the web compositor");
	});
});

describe("native program pass submission", () => {
	/**
	 * The compositor keeps ONE extraction canvas for the process and every
	 * bitmap upload draws through it, so pixel assertions must drive that shared
	 * painter. The first bitmap upload in this file establishes it.
	 */
	let paintedPixel: readonly [number, number, number, number] = [0, 0, 0, 0];
	const sharedExtractContext = {
		clearRect: () => undefined,
		drawImage: (source: unknown) => {
			if (
				typeof source === "object" &&
				source !== null &&
				"pixel" in source &&
				Array.isArray(source.pixel) &&
				source.pixel.length === 4
			) {
				paintedPixel = [
					Number(source.pixel[0]),
					Number(source.pixel[1]),
					Number(source.pixel[2]),
					Number(source.pixel[3]),
				];
			}
		},
		getImageData: (_x: number, _y: number, width: number, height: number) => {
			const data = new Uint8ClampedArray(width * height * 4);
			for (let index = 0; index < width * height; index += 1) {
				data.set(paintedPixel, index * 4);
			}
			return { data };
		},
	};
	const sharedExtractCanvas = {
		width: 0,
		height: 0,
		getContext: () => sharedExtractContext,
	};

	test("uploads prepare textures, rewrites source/aux ids, then invokes the pass list", async () => {
		const nativeCanvas = sharedExtractCanvas;
		const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
		const invokeCommand = mock(
			async (command: string, args: Record<string, unknown>) => {
				calls.push({ command, args });
				if (command === "gpu_init") return true;
				if (command === "gpu_supports_storage_buffers") return true;
				if (command === "gpu_run_program_passes") {
					return readbackPacket([
						{ id: "controlpts", bytes: [1, 2, 3, 4], frameIndex: 7 },
					]);
				}
				return undefined;
			},
		);
		const originalDocument = globalThis.document;
		const originalImageElement = Object.getOwnPropertyDescriptor(
			globalThis,
			"HTMLImageElement",
		);
		Object.defineProperty(globalThis, "HTMLImageElement", {
			configurable: true,
			value: class HTMLImageElement {},
		});
		Object.defineProperty(globalThis, "document", {
			configurable: true,
			value: { createElement: () => nativeCanvas },
		});
		try {
			const compositor = new NativeCompositor({
				invokeCommand: invokeCommand as never,
			});
			await compositor.ensureInitialized({
				width: FRAME.width,
				height: FRAME.height,
			});
			const readbacks = await compositor.runProgramPasses(
				{
					instanceKey: "main/clip",
					frameIndex: 7,
					sourceTextureId: "source:main/clip:video",
					sourceWidth: 4,
					sourceHeight: 4,
					auxTextureId: "pano-rear:source:main/clip:video",
					passes: [{ shader: "capture" }],
				},
				[
					{
						kind: "native-texture",
						id: "source:main/clip:video",
						textureId: "native-7",
						width: 4,
						height: 4,
					},
					{
						kind: "external",
						id: "pano-rear:source:main/clip:video",
						source: nativeCanvas as unknown as CanvasImageSource,
						width: 4,
						height: 4,
					},
				],
			);
			expect(readbacks).toEqual([
				{
					id: "controlpts",
					bytes: new Uint8Array([1, 2, 3, 4]),
					frameIndex: 7,
				},
			]);
			const uploadIndex = calls.findIndex(
				(call) => call.command === "gpu_upload_texture_bin",
			);
			const submitIndex = calls.findIndex(
				(call) => call.command === "gpu_run_program_passes",
			);
			expect(uploadIndex).toBeGreaterThan(-1);
			expect(submitIndex).toBeGreaterThan(uploadIndex);
			const submission = calls[submitIndex]?.args.submission as Record<
				string,
				unknown
			>;
			expect(submission.sourceTextureId).toBe("native-7");
			expect(submission.auxTextureId).toBe("pano-rear:source:main/clip:video");
			expect(submission.frameIndex).toBe(7);
			expect(submission.passes).toEqual([{ shader: "capture" }]);
		} finally {
			Object.defineProperty(globalThis, "document", {
				configurable: true,
				value: originalDocument,
			});
			if (originalImageElement) {
				Object.defineProperty(
					globalThis,
					"HTMLImageElement",
					originalImageElement,
				);
			} else {
				Reflect.deleteProperty(globalThis, "HTMLImageElement");
			}
		}
	});

	test("forwards host prepare textures to the WASM fallback provider", async () => {
		const fallbackRun = mock(async () => []);
		const nativeCanvas = {
			width: 0,
			height: 0,
			getContext: () => ({ putImageData: () => undefined }),
		} as unknown as HTMLCanvasElement;
		const fallback = {
			ensureInitialized: mock(() => {}),
			getCanvas: mock(() => nativeCanvas),
			syncTextures: mock(() => {}),
			render: mock(() => true),
			invalidateFrameCache: mock(() => {}),
			renderLastFrame: mock(() => false),
			renderIndependent: mock(async () => null),
			beginExport: mock(async () => {}),
			endExport: mock(() => {}),
			resetProgramResources: mock(async () => {}),
			getLastRenderedFrame: mock(() => FRAME),
			runProgramPasses: fallbackRun,
		};
		const invokeCommand = mock(async () => {
			throw new Error("native GPU unavailable");
		});
		const originalDocument = globalThis.document;
		Object.defineProperty(globalThis, "document", {
			configurable: true,
			value: { createElement: () => nativeCanvas },
		});
		try {
			const compositor = new NativeCompositor({
				fallback: fallback as never,
				invokeCommand: invokeCommand as never,
			});
			await compositor.ensureInitialized({
				width: FRAME.width,
				height: FRAME.height,
			});
			const submission = {
				instanceKey: "main/clip",
				frameIndex: 4,
				sourceTextureId: "source:main/clip:video",
				sourceWidth: 4,
				sourceHeight: 4,
				passes: [{ shader: "capture" }],
			};
			const textures = [
				{
					kind: "placeholder" as const,
					id: "source:main/clip:video",
					source: nativeCanvas as unknown as CanvasImageSource,
					width: 2,
					height: 2,
				},
			];
			await compositor.runProgramPasses(submission, textures);
			expect(fallbackRun).toHaveBeenCalledWith(submission, textures);
		} finally {
			Object.defineProperty(globalThis, "document", {
				configurable: true,
				value: originalDocument,
			});
		}
	});

	test("declares the capped upload size a provider pass really runs against", async () => {
		const extractContext = {
			clearRect: () => undefined,
			drawImage: () => undefined,
			getImageData: (
				_x: number,
				_y: number,
				width: number,
				height: number,
			) => ({
				data: new Uint8ClampedArray(width * height * 4),
			}),
		};
		const nativeCanvas = {
			width: 0,
			height: 0,
			getContext: () => extractContext,
		};
		const calls: Array<{
			command: string;
			args: Record<string, unknown>;
			options?: Record<string, unknown>;
		}> = [];
		const invokeCommand = mock(
			async (
				command: string,
				args: Record<string, unknown>,
				options?: Record<string, unknown>,
			) => {
				calls.push({ command, args, options });
				if (command === "gpu_init") return true;
				if (command === "gpu_supports_storage_buffers") return true;
				if (command === "gpu_run_program_passes") return readbackPacket([]);
				return undefined;
			},
		);
		const originalDocument = globalThis.document;
		const originalImageElement = Object.getOwnPropertyDescriptor(
			globalThis,
			"HTMLImageElement",
		);
		Object.defineProperty(globalThis, "HTMLImageElement", {
			configurable: true,
			value: class HTMLImageElement {},
		});
		Object.defineProperty(globalThis, "document", {
			configurable: true,
			value: { createElement: () => nativeCanvas },
		});
		try {
			const compositor = new NativeCompositor({
				invokeCommand: invokeCommand as never,
			});
			await compositor.ensureInitialized({
				width: FRAME.width,
				height: FRAME.height,
			});
			// A 2880-wide decoded sample. The provider prepared against that full
			// geometry, but the bitmap upload path caps the GPU texture at 2048,
			// so the pass submission must declare what the texture really is.
			await compositor.runProgramPasses(
				{
					instanceKey: "__scene:1:|main/clip",
					frameIndex: 3,
					sourceTextureId: "__scene:1:source:main/clip:video",
					sourceWidth: 2880,
					sourceHeight: 1620,
					passes: [{ shader: "capture" }],
				},
				[
					{
						kind: "external",
						id: "__scene:1:source:main/clip:video",
						source: nativeCanvas as unknown as CanvasImageSource,
						width: 2880,
						height: 1620,
					},
				],
			);
			const upload = calls.find(
				(call) => call.command === "gpu_upload_texture_bin",
			);
			const headers = upload?.options?.headers as
				| Record<string, string>
				| undefined;
			expect([headers?.["x-width"], headers?.["x-height"]]).toEqual([
				"2048",
				"1152",
			]);
			const submit = calls.find(
				(call) => call.command === "gpu_run_program_passes",
			);
			const submission = submit?.args.submission as Record<string, unknown>;
			// The guard compares against the uploaded texture, not the decoded
			// geometry the provider solved on.
			expect(submission.sourceWidth).toBe(2048);
			expect(submission.sourceHeight).toBe(1152);
			expect(submission.sourceTextureId).toBe(
				"__scene:1:source:main/clip:video",
			);
		} finally {
			Object.defineProperty(globalThis, "document", {
				configurable: true,
				value: originalDocument,
			});
			if (originalImageElement) {
				Object.defineProperty(
					globalThis,
					"HTMLImageElement",
					originalImageElement,
				);
			} else {
				Reflect.deleteProperty(globalThis, "HTMLImageElement");
			}
		}
	});

	test("resolves every surface-scoped alias to the one native handle they share", async () => {
		const submissions: Record<string, unknown>[] = [];
		const invokeCommand = mock(
			async (command: string, args: Record<string, unknown>) => {
				if (command === "gpu_init") return true;
				if (command === "gpu_supports_storage_buffers") return true;
				if (command === "gpu_run_program_passes") {
					submissions.push(args.submission as Record<string, unknown>);
					return readbackPacket([]);
				}
				return undefined;
			},
		);
		const originalDocument = globalThis.document;
		const nativeCanvas = {
			width: 0,
			height: 0,
			getContext: () => ({ putImageData: () => undefined }),
		};
		Object.defineProperty(globalThis, "document", {
			configurable: true,
			value: { createElement: () => nativeCanvas },
		});
		try {
			const compositor = new NativeCompositor({
				invokeCommand: invokeCommand as never,
			});
			await compositor.ensureInitialized({
				width: FRAME.width,
				height: FRAME.height,
			});
			// Two surfaces prepare the same authored occurrence. Their compositor
			// entries are distinct, but both decode from one native session, so both
			// descriptors name the SAME published native texture — the alias that
			// makes per-surface decoder sessions mandatory.
			for (const surface of ["__scene:1:", "__scene:2:"]) {
				await compositor.runProgramPasses(
					{
						instanceKey: `${surface}|main/clip`,
						frameIndex: 1,
						sourceTextureId: `${surface}source:main/clip:video`,
						sourceWidth: 4,
						sourceHeight: 4,
						passes: [{ shader: "capture" }],
					},
					[
						{
							kind: "native-texture",
							id: `${surface}source:main/clip:video`,
							textureId: "video:shared-session:frame",
							width: 4,
							height: 4,
						},
					],
				);
			}
			expect(submissions).toHaveLength(2);
			expect(submissions[0]?.sourceTextureId).toBe(
				"video:shared-session:frame",
			);
			expect(submissions[1]?.sourceTextureId).toBe(
				"video:shared-session:frame",
			);
		} finally {
			Object.defineProperty(globalThis, "document", {
				configurable: true,
				value: originalDocument,
			});
		}
	});

	test("re-uploads a video-frame slot for each new sample under one id", async () => {
		const uploads: Array<{ bytes: Uint8Array; id: string }> = [];
		const commands: string[] = [];
		const nativeCanvas = sharedExtractCanvas;
		const invokeCommand = mock(
			async (
				command: string,
				args: Record<string, unknown>,
				options?: Record<string, unknown>,
			) => {
				commands.push(command);
				if (command === "gpu_init") return true;
				if (command === "gpu_supports_storage_buffers") return true;
				if (command === "gpu_upload_texture_bin") {
					uploads.push({
						bytes: args as Uint8Array,
						id: String(
							(options?.headers as Record<string, string> | undefined)?.[
								"x-texture-id"
							],
						),
					});
					return true;
				}
				if (command === "gpu_run_program_passes") return readbackPacket([]);
				return undefined;
			},
		);
		const originalDocument = globalThis.document;
		const originalImageElement = Object.getOwnPropertyDescriptor(
			globalThis,
			"HTMLImageElement",
		);
		Object.defineProperty(globalThis, "HTMLImageElement", {
			configurable: true,
			value: class HTMLImageElement {},
		});
		Object.defineProperty(globalThis, "document", {
			configurable: true,
			value: { createElement: () => nativeCanvas },
		});
		try {
			const compositor = new NativeCompositor({
				invokeCommand: invokeCommand as never,
			});
			await compositor.ensureInitialized({
				width: FRAME.width,
				height: FRAME.height,
			});
			const submission = {
				instanceKey: "main/clip",
				frameIndex: 1,
				sourceTextureId: "source:main/clip:video",
				sourceWidth: 4,
				sourceHeight: 4,
				passes: [{ shader: "capture" }],
			};
			const sampleA = { pixel: [255, 0, 0, 255] as const };
			const sampleB = { pixel: [0, 255, 0, 255] as const };
			const descriptor = (source: object) => ({
				kind: "video-frame" as const,
				id: "source:main/clip:video",
				source: source as CanvasImageSource,
				width: 4,
				height: 4,
			});
			await compositor.runProgramPasses(submission, [descriptor(sampleA)]);
			await compositor.runProgramPasses(submission, [descriptor(sampleB)]);
			// A fresh sample under the same id is uploaded again — the id alone is
			// not immutability. Assert the bytes handed to the host, not the echo.
			expect(uploads).toHaveLength(2);
			expect(Array.from(uploads[0]?.bytes.slice(0, 4) ?? [])).toEqual([
				255, 0, 0, 255,
			]);
			expect(Array.from(uploads[1]?.bytes.slice(0, 4) ?? [])).toEqual([
				0, 255, 0, 255,
			]);
			const submitIndexes = commands
				.map((command, index) => ({ command, index }))
				.filter((entry) => entry.command === "gpu_run_program_passes");
			const uploadIndexes = commands
				.map((command, index) => ({ command, index }))
				.filter((entry) => entry.command === "gpu_upload_texture_bin");
			// The second sample is on the host before the second capture runs.
			expect(uploadIndexes[1]?.index).toBeLessThan(
				submitIndexes[1]?.index ?? -1,
			);
			// Re-syncing the very same sample object is immutable: no re-upload.
			await compositor.runProgramPasses(submission, [descriptor(sampleB)]);
			expect(uploads).toHaveLength(2);
		} finally {
			Object.defineProperty(globalThis, "document", {
				configurable: true,
				value: originalDocument,
			});
			if (originalImageElement) {
				Object.defineProperty(
					globalThis,
					"HTMLImageElement",
					originalImageElement,
				);
			} else {
				Reflect.deleteProperty(globalThis, "HTMLImageElement");
			}
		}
	});

	test("refuses program passes before the native GPU is ready", async () => {
		const compositor = new NativeCompositor({
			invokeCommand: mock(async () => true) as never,
		});
		await expect(
			compositor.runProgramPasses({
				instanceKey: "main/clip",
				frameIndex: 1,
				sourceTextureId: "source:main/clip:video",
				sourceWidth: 4,
				sourceHeight: 4,
				passes: [],
			}),
		).rejects.toThrow("GPU not initialized");
	});
});
