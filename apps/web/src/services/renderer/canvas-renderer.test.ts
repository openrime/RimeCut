import { afterEach, expect, spyOn, test } from "bun:test";
import type { RenderFramePresentedContext } from "@rimecut/api";
import { sceneWithTracks, videoElement } from "@/test-utils/factories";
import { buildScene } from "./scene-builder";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { TICKS_PER_SECOND } from "@/lib/wasm";
import type { MediaAsset } from "@/lib/media/types";
import type {
	PreparedSceneFrame,
	SceneFrameRequest,
} from "./scene-frame-adapter";
import {
	HostSceneResources,
	prepareHostSceneFrame,
	preparedFramePlan,
} from "./scene-frame-host";
import { setRendererVideoCache } from "./video-cache-resolver";
import { CanvasRenderer } from "./canvas-renderer";
import {
	compositorHost,
	type ExportFrameLease,
} from "./compositor/compositor-host";

const FEATURE_ID = "canvas-renderer-presented-test";

const VIDEO_ASSET: MediaAsset = {
	id: "media-1",
	name: "clip",
	type: "video",
	size: 1,
	lastModified: 0,
	width: 1920,
	height: 1080,
	duration: 10,
	fps: 30,
	source: { kind: "file", file: new File([], "clip.mp4") },
	url: "blob:clip",
};

function videoRequest(time = 120_000): SceneFrameRequest {
	return {
		payload: {
			id: "scene-1",
			tracks: {
				main: {
					id: "main",
					type: "video",
					elements: [
						{
							id: "clip",
							name: "Clip",
							type: "video",
							mediaId: "media-1",
							startTime: 0,
							duration: 10 * TICKS_PER_SECOND,
							trimStart: 0,
							trimEnd: 0,
							params: {},
						},
					],
				},
				overlay: [],
				audio: [],
			},
		},
		time,
		width: 1920,
		height: 1080,
		positionScale: 1,
		background: { type: "color", color: "#000000" },
	};
}

function installVideoCache(): void {
	// Same decoded source every frame: presentation feedback follows the
	// prepared plan's sample identity rather than any cache-side randomness.
	setRendererVideoCache({
		releaseSourceOwner: () => {},
		hasSecondaryTrack: () => false,
		getFrameAt: async () => ({
			kind: "video-frame",
			source: {} as VideoFrame,
			width: 1920,
			height: 1080,
			timestamp: 0.5,
		}),
		getExactFrameAt: async () => ({
			kind: "video-frame",
			source: {} as VideoFrame,
			width: 1920,
			height: 1080,
			timestamp: 0.5,
		}),
	});
}

/** The renderer only needs an OffscreenCanvas with a 2D context here. */
function installCanvasStubs(): () => void {
	const context = {
		clearRect: () => undefined,
		putImageData: () => undefined,
		drawImage: () => undefined,
	};
	class TestOffscreenCanvas {
		width: number;
		height: number;
		constructor(width: number, height: number) {
			this.width = width;
			this.height = height;
		}
		getContext() {
			return context;
		}
	}
	const originalOffscreen = Object.getOwnPropertyDescriptor(
		globalThis,
		"OffscreenCanvas",
	);
	Object.defineProperty(globalThis, "OffscreenCanvas", {
		configurable: true,
		writable: true,
		value: TestOffscreenCanvas,
	});
	return () => {
		if (originalOffscreen)
			Object.defineProperty(globalThis, "OffscreenCanvas", originalOffscreen);
		else Reflect.deleteProperty(globalThis, "OffscreenCanvas");
	};
}

async function prepareTestFrame(): Promise<PreparedSceneFrame> {
	installVideoCache();
	const resources = new HostSceneResources();
	try {
		return await prepareHostSceneFrame(videoRequest(), [VIDEO_ASSET], {
			resources,
			exact: true,
		});
	} finally {
		resources.dispose();
	}
}

type PresentedLog = {
	readonly contexts: RenderFramePresentedContext[];
	waitFor(count: number): Promise<void>;
};

function capturePresented(
	count = 1,
	{ submit = false }: { submit?: boolean } = {},
): PresentedLog {
	const contexts: RenderFramePresentedContext[] = [];
	const settled = Promise.withResolvers<void>();
	injectionDispatcher.register({
		featureId: FEATURE_ID,
		point: "render.framePresented",
		handle: async (ctx) => {
			contexts.push(ctx);
			if (submit && ctx.submitPasses) {
				await ctx.submitPasses([{ op: "readback", shader: "capture" }]);
			}
			if (contexts.length >= count) settled.resolve();
		},
	});
	return {
		contexts,
		waitFor: async (expected: number) => {
			if (contexts.length < expected) await settled.promise;
		},
	};
}

function createRenderer(): CanvasRenderer {
	return new CanvasRenderer({
		width: 1920,
		height: 1080,
		fps: { numerator: 30, denominator: 1 },
	});
}

afterEach(() => {
	injectionDispatcher.unregisterFeature(FEATURE_ID);
	setRendererVideoCache(null);
});

test("a switched compositor is ready before same-frame plugin capture", async () => {
	const restoreCanvas = installCanvasStubs();
	installVideoCache();
	const renderer = createRenderer();
	const gate = Promise.withResolvers<void>();
	let ready = false;
	let captured: readonly number[] = [];
	const ensure = spyOn(compositorHost, "ensureInitialized").mockImplementation(
		async () => {
			await gate.promise;
			ready = true;
		},
	);
	const passes = spyOn(compositorHost, "runProgramPasses").mockImplementation(
		async (submission) => {
			if (!ready) throw new Error("Compositor is not initialized");
			const pass = submission.passes[0] as
				| { readback?: { id?: string } }
				| undefined;
			return [
				{
					id: pass?.readback?.id ?? "",
					bytes: new Uint8Array([31, 87]),
					frameIndex: submission.frameIndex,
				},
			];
		},
	);
	injectionDispatcher.register({
		featureId: FEATURE_ID,
		point: "render.prepareFrame",
		handle: async (ctx) => {
			const result = await ctx.submitPreparePasses?.([
				{
					op: "readback",
					shader: "",
					readback: { id: "capture", source: { kind: "frame-source" } },
				},
			]);
			captured = Array.from(result?.[0]?.bytes ?? []);
		},
	});
	const node = buildScene({
		tracks: sceneWithTracks({
			mainElements: [videoElement({ id: "clip", mediaId: VIDEO_ASSET.id })],
		}).tracks,
		mediaAssets: [VIDEO_ASSET],
		canvasSize: { width: 1920, height: 1080 },
		background: { type: "color", color: "#000000" },
		duration: 5 * TICKS_PER_SECOND,
		isPreview: true,
	});
	try {
		const preparing = renderer.prepareAsync({ node, time: 0 });
		await Promise.resolve();
		gate.resolve();
		const prepared = await preparing;
		try {
			expect(captured).toEqual([31, 87]);
			expect(prepared.frame.items[0]?.type).toBe("layer");
		} finally {
			prepared.release();
		}
	} finally {
		gate.resolve();
		passes.mockRestore();
		ensure.mockRestore();
		renderer.dispose();
		restoreCanvas();
	}
});

test("a frame prepared before backend resource release is never presented by its replacement", async () => {
	const restoreCanvas = installCanvasStubs();
	installVideoCache();
	const renderer = createRenderer();
	const ensure = spyOn(compositorHost, "ensureInitialized").mockReturnValue(
		undefined,
	);
	const render = spyOn(compositorHost, "render").mockReturnValue(true);
	const node = buildScene({
		tracks: sceneWithTracks({
			mainElements: [videoElement({ id: "clip", mediaId: VIDEO_ASSET.id })],
		}).tracks,
		mediaAssets: [VIDEO_ASSET],
		canvasSize: { width: 1920, height: 1080 },
		background: { type: "color", color: "#000000" },
		duration: 5 * TICKS_PER_SECOND,
		isPreview: true,
	});
	let prepared: PreparedSceneFrame | undefined;
	try {
		prepared = await renderer.prepareAsync({ node, time: 0 });
		await compositorHost.releaseSessionResources();
		expect(renderer.renderPrepared(prepared)).toBe(false);
		expect(render).not.toHaveBeenCalled();
	} finally {
		prepared?.release();
		render.mockRestore();
		ensure.mockRestore();
		renderer.dispose();
		restoreCanvas();
	}
});

test("preview render dispatches the compositor's presented result once per frame", async () => {
	const restoreCanvas = installCanvasStubs();
	const renderer = createRenderer();
	const prepared = await prepareTestFrame();
	const ensure = spyOn(compositorHost, "ensureInitialized").mockReturnValue(
		undefined,
	);
	const render = spyOn(compositorHost, "render")
		.mockReturnValueOnce(true)
		.mockReturnValueOnce(Promise.resolve(false));
	const log = capturePresented(2);
	try {
		expect(renderer.renderPrepared(prepared)).toBe(true);
		expect(await renderer.renderPrepared(prepared)).toBe(false);
		await log.waitFor(2);
		expect(log.contexts.map((ctx) => ctx.presented)).toEqual([true, false]);
		for (const ctx of log.contexts) {
			expect(ctx.instanceKey).toBe("main/clip");
			expect(ctx.sourcePtsUs).toBe(500_000);
			expect(ctx.frameIndex).toBe(
				preparedFramePlan(prepared)?.frameIndex ?? -1,
			);
		}
	} finally {
		render.mockRestore();
		ensure.mockRestore();
		restoreCanvas();
	}
});

test("native submission can release preparation without reporting browser presentation early", async () => {
	const restoreCanvas = installCanvasStubs();
	const renderer = createRenderer();
	const prepared = await prepareTestFrame();
	const ensure = spyOn(compositorHost, "ensureInitialized").mockReturnValue(
		undefined,
	);
	const browser = Promise.withResolvers<boolean>();
	let submitted = false;
	const render = spyOn(compositorHost, "render").mockImplementation(
		(_frame, _textures, onSubmitted) => {
			onSubmitted?.();
			return browser.promise;
		},
	);
	const log = capturePresented();
	try {
		const pending = renderer.renderPrepared(prepared, () => {
			submitted = true;
		});
		expect(submitted).toBe(true);
		expect(log.contexts).toHaveLength(0);
		browser.resolve(true);
		expect(await pending).toBe(true);
		await log.waitFor(1);
		expect(log.contexts.map((context) => context.presented)).toEqual([true]);
	} finally {
		browser.resolve(false);
		render.mockRestore();
		ensure.mockRestore();
		prepared.release();
		renderer.dispose();
		restoreCanvas();
	}
});

test("owned export frames dispatch presented feedback against the prepared identity", async () => {
	const restoreCanvas = installCanvasStubs();
	const renderer = createRenderer();
	const prepared = await prepareTestFrame();
	const lease: ExportFrameLease = {
		canvas: {} as OffscreenCanvas,
		release: () => undefined,
	};
	const exportFrame = spyOn(
		compositorHost,
		"renderExportFrame",
	).mockResolvedValue(lease);
	const runner = spyOn(compositorHost, "runProgramPasses").mockResolvedValue(
		[],
	);
	const log = capturePresented(1, { submit: true });
	try {
		expect(await renderer.renderPreparedExport(prepared)).toBe(lease);
		await log.waitFor(1);
		expect(exportFrame).toHaveBeenCalledTimes(1);
		expect(exportFrame).toHaveBeenCalledWith(prepared.frame, prepared.textures);
		expect(log.contexts).toHaveLength(1);
		const ctx = log.contexts[0];
		if (!ctx) throw new Error("presented context missing");
		expect(ctx.presented).toBe(true);
		expect(ctx.instanceKey).toBe("main/clip");
		expect(ctx.frameIndex).toBe(preparedFramePlan(prepared)?.frameIndex ?? -1);
		expect(runner).toHaveBeenCalledTimes(1);
		const submission = runner.mock.calls[0]?.[0];
		expect(submission?.frameIndex).toBe(ctx.frameIndex);
		expect(submission?.sourceTextureId).toMatch(
			/^__scene:\d+:source:main\/clip:video$/,
		);
	} finally {
		runner.mockRestore();
		exportFrame.mockRestore();
		restoreCanvas();
	}
});

test("a failed owned export reports no presentation", async () => {
	const restoreCanvas = installCanvasStubs();
	const renderer = createRenderer();
	const prepared = await prepareTestFrame();
	const exportFrame = spyOn(
		compositorHost,
		"renderExportFrame",
	).mockRejectedValue(new Error("export surface lost"));
	const log = capturePresented();
	try {
		await expect(renderer.renderPreparedExport(prepared)).rejects.toThrow(
			"export surface lost",
		);
		expect(log.contexts).toHaveLength(0);
	} finally {
		exportFrame.mockRestore();
		restoreCanvas();
	}
});

async function captureToCanvas(
	renderer: CanvasRenderer,
	prepared: PreparedSceneFrame,
	independent: CanvasImageSource | null,
): Promise<void> {
	renderer.prepareAsync = async () => prepared;
	const targetCanvas = {
		width: 1920,
		height: 1080,
		getContext: () => ({
			clearRect: () => undefined,
			drawImage: () => undefined,
		}),
	} as unknown as HTMLCanvasElement;
	const render = spyOn(compositorHost, "renderIndependent").mockResolvedValue(
		independent,
	);
	try {
		await renderer.renderToCanvasAsync({
			node: {} as never,
			time: 0,
			targetCanvas,
		});
	} finally {
		render.mockRestore();
	}
}

test("independent capture dispatches presented feedback once", async () => {
	const restoreCanvas = installCanvasStubs();
	const renderer = createRenderer();
	const prepared = await prepareTestFrame();
	const log = capturePresented();
	try {
		await captureToCanvas(renderer, prepared, {
			width: 1920,
			height: 1080,
		} as CanvasImageSource);
		expect(log.contexts).toHaveLength(1);
		expect(log.contexts[0]?.presented).toBe(true);
		expect(log.contexts[0]?.instanceKey).toBe("main/clip");
	} finally {
		restoreCanvas();
	}
});

test("an unavailable independent capture reports a dropped frame", async () => {
	const restoreCanvas = installCanvasStubs();
	const renderer = createRenderer();
	const prepared = await prepareTestFrame();
	const log = capturePresented();
	try {
		await expect(captureToCanvas(renderer, prepared, null)).rejects.toThrow(
			"Independent frame capture is unavailable",
		);
		expect(log.contexts).toHaveLength(1);
		expect(log.contexts[0]?.presented).toBe(false);
	} finally {
		restoreCanvas();
	}
});

test.each([
	"throw",
	"reject",
] as const)("a preview render %s cancels exactly its prepared frame before propagating the error", async (failure) => {
	const restoreCanvas = installCanvasStubs();
	const renderer = createRenderer();
	const prepared = await prepareTestFrame();
	const ensure = spyOn(compositorHost, "ensureInitialized").mockReturnValue(
		undefined,
	);
	const render = spyOn(compositorHost, "render").mockImplementation(() => {
		const error = new Error("preview surface lost");
		if (failure === "throw") throw error;
		return Promise.reject(error);
	});
	const log = capturePresented();
	try {
		await expect(
			Promise.resolve().then(() => renderer.renderPrepared(prepared)),
		).rejects.toThrow("preview surface lost");
		await log.waitFor(1);
		expect(log.contexts).toHaveLength(1);
		expect(log.contexts[0]).toMatchObject({
			presented: false,
			frameIndex: preparedFramePlan(prepared)?.frameIndex,
			instanceKey: "main/clip",
			sourcePtsUs: 500_000,
		});
	} finally {
		render.mockRestore();
		ensure.mockRestore();
		restoreCanvas();
	}
});

test("renderPreparedExport awaits async render.framePresented before returning the export lease", async () => {
	const restoreCanvas = installCanvasStubs();
	const renderer = createRenderer();
	const prepared = await prepareTestFrame();
	const lease: ExportFrameLease = {
		canvas: {} as OffscreenCanvas,
		release: () => undefined,
	};
	const exportFrame = spyOn(
		compositorHost,
		"renderExportFrame",
	).mockResolvedValue(lease);
	const runner = spyOn(compositorHost, "runProgramPasses").mockResolvedValue(
		[],
	);
	const finalizeGate = Promise.withResolvers<void>();
	const events: string[] = [];
	injectionDispatcher.register({
		featureId: FEATURE_ID,
		point: "render.framePresented",
		handle: async (ctx) => {
			events.push("presented-start");
			await finalizeGate.promise;
			await ctx.submitPasses?.([{ op: "readback", shader: "finalize" }]);
			events.push("presented-done");
		},
	});
	try {
		let resolved = false;
		const pending = renderer.renderPreparedExport(prepared).then((result) => {
			resolved = true;
			events.push("export-resolved");
			return result;
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(events).toEqual(["presented-start"]);
		expect(resolved).toBe(false);
		finalizeGate.resolve();
		expect(await pending).toBe(lease);
		expect(events).toEqual([
			"presented-start",
			"presented-done",
			"export-resolved",
		]);
		expect(runner).toHaveBeenCalledTimes(1);
	} finally {
		finalizeGate.resolve();
		runner.mockRestore();
		exportFrame.mockRestore();
		prepared.release();
		renderer.dispose();
		restoreCanvas();
	}
});

test("renderPrepared awaits async render.framePresented when awaitPresented is set for export", async () => {
	const restoreCanvas = installCanvasStubs();
	const renderer = createRenderer();
	const prepared = await prepareTestFrame();
	const ensure = spyOn(compositorHost, "ensureInitialized").mockReturnValue(
		undefined,
	);
	const render = spyOn(compositorHost, "render").mockReturnValue(true);
	const finalizeGate = Promise.withResolvers<void>();
	const events: string[] = [];
	injectionDispatcher.register({
		featureId: FEATURE_ID,
		point: "render.framePresented",
		handle: async () => {
			events.push("presented-start");
			await finalizeGate.promise;
			events.push("presented-done");
		},
	});
	try {
		let resolved = false;
		const pending = Promise.resolve(
			renderer.renderPrepared(prepared, undefined, { awaitPresented: true }),
		).then((result) => {
			resolved = true;
			events.push("render-resolved");
			return result;
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(events).toEqual(["presented-start"]);
		expect(resolved).toBe(false);
		finalizeGate.resolve();
		expect(await pending).toBe(true);
		expect(events).toEqual([
			"presented-start",
			"presented-done",
			"render-resolved",
		]);
	} finally {
		finalizeGate.resolve();
		render.mockRestore();
		ensure.mockRestore();
		prepared.release();
		renderer.dispose();
		restoreCanvas();
	}
});
