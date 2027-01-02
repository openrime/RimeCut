import { afterEach, expect, test } from "bun:test";
import type { invoke } from "@tauri-apps/api/core";
import type { FrameDescriptor } from "@/services/renderer/compositor/types";
import { NativeGpuFramePresenter } from "./native-gpu-frame-presenter";

const restore: Array<() => void> = [];
afterEach(() => {
	for (const action of restore.splice(0).reverse()) action();
});

function globalValue(key: string, value: unknown): void {
	const old = Object.getOwnPropertyDescriptor(globalThis, key);
	Object.defineProperty(globalThis, key, { configurable: true, value });
	restore.push(() => {
		if (old) Object.defineProperty(globalThis, key, old);
		else Reflect.deleteProperty(globalThis, key);
	});
}

const frame: FrameDescriptor = {
	width: 64,
	height: 48,
	time: 2,
	clear: { color: [0, 0, 0, 1] },
	items: [],
};

function harness(holdDelivery = false, ringUnavailable = false) {
	const calls: string[] = [];
	const delivered = Promise.withResolvers<MediaStream>();
	const copyDone = Promise.withResolvers<void>();
	let streamController: ReadableStreamDefaultController<VideoFrame>;
	const readable = new ReadableStream<VideoFrame>({
		start(controller) {
			streamController = controller;
		},
	});
	const picture = {
		close() {
			calls.push("close-picture");
		},
	};
	const track = {
		stop() {
			calls.push("stop-track");
		},
	};
	globalValue("chrome", {
		webview: {
			getTextureStream() {
				calls.push("request-stream");
				return delivered.promise;
			},
		},
	});
	globalValue(
		"MediaStreamTrackProcessor",
		class {
			readable = readable;
		},
	);
	globalValue("navigator", {
		gpu: { getPreferredCanvasFormat: () => "bgra8unorm" },
	});
	globalValue("GPUTextureUsage", { RENDER_ATTACHMENT: 1, COPY_DST: 2 });
	const context = {
		configure() {
			calls.push("configure");
		},
		getCurrentTexture: () => ({}),
		unconfigure() {
			calls.push("unconfigure");
		},
	};
	const canvas = {
		width: 0,
		height: 0,
		getContext: () => context,
	} as unknown as HTMLCanvasElement;
	const device = {
		queue: {
			copyExternalImageToTexture(source: { source: unknown }) {
				expect(source.source).toBe(picture);
				calls.push("gpu-copy");
			},
			onSubmittedWorkDone: () => copyDone.promise,
		},
	} as unknown as GPUDevice;
	const deliver = () => {
		delivered.resolve({
			getVideoTracks: () => [track],
		} as unknown as MediaStream);
		streamController.enqueue(picture as unknown as VideoFrame);
	};
	const invokeCommand = (async (command: string) => {
		calls.push(command);
		if (command === "gpu_preview_stream_open")
			return { streamId: "stream", epoch: 3 };
		if (command === "gpu_preview_stream_present") {
			if (ringUnavailable) return { ready: false, epoch: 3 };
			if (!holdDelivery) deliver();
			return { ready: true, epoch: 3, sequence: 1 };
		}
	}) as typeof invoke;
	return {
		calls,
		copyDone,
		deliver,
		presenter: new NativeGpuFramePresenter(canvas, device, invokeCommand),
	};
}

test("native ring backpressure fails over instead of waiting indefinitely", async () => {
	const { presenter } = harness(false, true);
	await expect(presenter.present(frame)).rejects.toThrow(
		"native preview ring remained unavailable",
	);
	await presenter.dispose();
});

test("concurrent present calls with a size change serialize without closing an in-flight submit", async () => {
	let activeSubmits = 0;
	let maxConcurrent = 0;
	let streamClosedDuringSubmit = false;
	let currentStreamId = 0;
	let openStreamId: string | null = null;
	const firstSubmitGate = Promise.withResolvers<void>();
	const firstSubmitEntered = Promise.withResolvers<void>();
	const calls: string[] = [];
	globalValue("chrome", {
		webview: {
			getTextureStream(id: string) {
				calls.push(`request-stream:${id}`);
				const readable = new ReadableStream<VideoFrame>({
					start(controller) {
						controller.enqueue({ close() {} } as unknown as VideoFrame);
					},
				});
				globalValue(
					"MediaStreamTrackProcessor",
					class {
						readable = readable;
					},
				);
				return Promise.resolve({
					getVideoTracks: () => [{ stop() {} }],
					getTracks: () => [{ stop() {} }],
				} as unknown as MediaStream);
			},
		},
	});
	globalValue("navigator", {
		gpu: { getPreferredCanvasFormat: () => "bgra8unorm" },
	});
	globalValue("GPUTextureUsage", { RENDER_ATTACHMENT: 1, COPY_DST: 2 });
	const canvas = {
		width: 0,
		height: 0,
		getContext: () => ({
			configure() {},
			getCurrentTexture: () => ({}),
			unconfigure() {},
		}),
	} as unknown as HTMLCanvasElement;
	const device = {
		queue: {
			copyExternalImageToTexture() {},
			onSubmittedWorkDone: () => Promise.resolve(),
		},
	} as unknown as GPUDevice;
	const invokeCommand = (async (
		command: string,
		args?: Record<string, unknown>,
	) => {
		if (command === "gpu_preview_stream_open") {
			openStreamId = `stream-${++currentStreamId}`;
			return { streamId: openStreamId, epoch: 1 };
		}
		if (command === "gpu_preview_stream_close") {
			if (activeSubmits > 0) streamClosedDuringSubmit = true;
			if (openStreamId === args?.streamId) openStreamId = null;
			return undefined;
		}
		if (command === "gpu_preview_stream_present") {
			activeSubmits++;
			maxConcurrent = Math.max(maxConcurrent, activeSubmits);
			try {
				if (args?.streamId === "stream-1") {
					firstSubmitEntered.resolve();
					await firstSubmitGate.promise;
				}
				if (openStreamId !== args?.streamId)
					throw new Error("native preview stream is closed");
				return {
					ready: true,
					epoch: 1,
					sequence: args?.sequence as number,
				};
			} finally {
				activeSubmits--;
			}
		}
	}) as typeof invoke;

	const presenter = new NativeGpuFramePresenter(canvas, device, invokeCommand, {
		startTimeoutMs: 500,
		backpressureTimeoutMs: 250,
	});
	const first = presenter.present({ ...frame, width: 2048, height: 1024 });
	await firstSubmitEntered.promise;
	const second = presenter.present({ ...frame, width: 1200, height: 600 });
	await Promise.resolve();
	firstSubmitGate.resolve();
	expect(await first).toBe(true);
	expect(await second).toBe(true);
	expect(maxConcurrent).toBe(1);
	expect(streamClosedDuringSubmit).toBe(false);
	await presenter.dispose();
});

test("cold stream startup waits past backpressure budget until StartRequested arrives", async () => {
	let polls = 0;
	const readable = new ReadableStream<VideoFrame>({
		start(controller) {
			controller.enqueue({ close() {} } as unknown as VideoFrame);
		},
	});
	globalValue("chrome", {
		webview: {
			getTextureStream() {
				return Promise.resolve({
					getVideoTracks: () => [{ stop() {} }],
					getTracks: () => [{ stop() {} }],
				} as unknown as MediaStream);
			},
		},
	});
	globalValue(
		"MediaStreamTrackProcessor",
		class {
			readable = readable;
		},
	);
	globalValue("navigator", {
		gpu: { getPreferredCanvasFormat: () => "bgra8unorm" },
	});
	globalValue("GPUTextureUsage", { RENDER_ATTACHMENT: 1, COPY_DST: 2 });
	const canvas = {
		width: 0,
		height: 0,
		getContext: () => ({
			configure() {},
			getCurrentTexture: () => ({}),
			unconfigure() {},
		}),
	} as unknown as HTMLCanvasElement;
	const device = {
		queue: {
			copyExternalImageToTexture() {},
			onSubmittedWorkDone: () => Promise.resolve(),
		},
	} as unknown as GPUDevice;
	const invokeCommand = (async (
		command: string,
		args?: Record<string, unknown>,
	) => {
		if (command === "gpu_preview_stream_open")
			return { streamId: "stream", epoch: 1 };
		if (command === "gpu_preview_stream_present") {
			polls++;
			if (polls < 5) return { ready: false, starting: true };
			return { ready: true, epoch: 1, sequence: args?.sequence as number };
		}
	}) as typeof invoke;
	const presenter = new NativeGpuFramePresenter(canvas, device, invokeCommand, {
		startTimeoutMs: 500,
		backpressureTimeoutMs: 5,
	});
	expect(await presenter.present(frame)).toBe(true);
	expect(polls).toBe(5);
	await presenter.dispose();
});

test("native source consumption admits prefetch before browser delivery completes", async () => {
	const { presenter, calls, copyDone, deliver } = harness(true);
	const submitted = Promise.withResolvers<void>();
	const presenting = presenter.present(frame, () => submitted.resolve());
	await submitted.promise;
	expect(await presenting).toBe(true);
	expect(calls).not.toContain("gpu-copy");
	deliver();
	for (let count = 0; count < 20 && !calls.includes("gpu-copy"); count++)
		await Promise.resolve();
	expect(calls).toContain("gpu-copy");
	copyDone.resolve();
	await presenter.dispose();
});

test("first GPU frame is submitted before waiting for the stream and closes after copy completion", async () => {
	const { presenter, calls, copyDone } = harness();
	const presenting = presenter.present(frame);
	for (let count = 0; count < 20 && !calls.includes("gpu-copy"); count++)
		await Promise.resolve();
	expect(calls.indexOf("request-stream")).toBeLessThan(
		calls.indexOf("gpu_preview_stream_present"),
	);
	expect(calls).toContain("gpu-copy");
	expect(calls).not.toContain("close-picture");
	expect(calls).not.toContain("gpu_render_frame");
	expect(await presenting).toBe(true);
	expect(calls).not.toContain("close-picture");
	copyDone.resolve();
	await presenter.dispose();
	expect(calls.filter((call) => call === "gpu-copy")).toHaveLength(1);
	expect(calls.filter((call) => call === "close-picture")).toHaveLength(1);
	expect(calls).toContain("stop-track");
	expect(calls).toContain("gpu_preview_stream_close");
});

test("disposed GPU presenter drains an already queued copy", async () => {
	const { presenter, calls, copyDone } = harness();
	const presenting = presenter.present(frame);
	expect(await presenting).toBe(true);
	for (let count = 0; count < 20 && !calls.includes("gpu-copy"); count++)
		await Promise.resolve();
	copyDone.resolve();
	await presenter.dispose();
	expect(calls.filter((call) => call === "close-picture")).toHaveLength(1);
	expect(await presenter.present(frame)).toBe(false);
});

test("retains the final frame across a full browser-copy backlog until a copy completes", async () => {
	const copied: string[] = [];
	const closed: string[] = [];
	let capturedMaxBufferSize: number | undefined;
	const copyCompletions: Array<ReturnType<typeof Promise.withResolvers<void>>> =
		[];
	let streamController!: ReadableStreamDefaultController<VideoFrame>;
	const readable = new ReadableStream<VideoFrame>({
		start(controller) {
			streamController = controller;
		},
	});
	const track = { stop() {} };
	globalValue("chrome", {
		webview: {
			getTextureStream() {
				return Promise.resolve({
					getVideoTracks: () => [track],
					getTracks: () => [track],
				} as unknown as MediaStream);
			},
		},
	});
	globalValue(
		"MediaStreamTrackProcessor",
		class {
			readable = readable;
			constructor(options: { maxBufferSize?: number }) {
				capturedMaxBufferSize = options.maxBufferSize;
			}
		},
	);
	globalValue("navigator", {
		gpu: { getPreferredCanvasFormat: () => "bgra8unorm" },
	});
	globalValue("GPUTextureUsage", { RENDER_ATTACHMENT: 1, COPY_DST: 2 });
	const canvas = {
		width: 0,
		height: 0,
		getContext: () => ({
			configure() {},
			getCurrentTexture: () => ({}),
			unconfigure() {},
		}),
	} as unknown as HTMLCanvasElement;
	const device = {
		queue: {
			copyExternalImageToTexture(source: { source: { id: string } }) {
				copied.push(source.source.id);
			},
			onSubmittedWorkDone: () => {
				const resolver = Promise.withResolvers<void>();
				copyCompletions.push(resolver);
				return resolver.promise;
			},
		},
	} as unknown as GPUDevice;
	const makePicture = (id: string) =>
		({
			id,
			close() {
				closed.push(id);
			},
		}) as unknown as VideoFrame;
	const invokeCommand = (async (
		command: string,
		args?: Record<string, unknown>,
	) => {
		if (command === "gpu_preview_stream_open")
			return { streamId: "stream-6", epoch: 1 };
		if (command === "gpu_preview_stream_present") {
			const sequence = args?.sequence as number;
			streamController.enqueue(makePicture(`frame-${sequence}`));
			return { ready: true, epoch: 1, sequence };
		}
		return undefined;
	}) as typeof invoke;

	const presenter = new NativeGpuFramePresenter(canvas, device, invokeCommand);
	for (let index = 1; index <= 5; index++) {
		expect(await presenter.present({ ...frame, time: index })).toBe(true);
	}
	for (let count = 0; count < 40 && copied.length < 4; count++) {
		await Promise.resolve();
	}
	// Four copies are still unresolved; the fifth and final frame must stay
	// pending rather than being silently closed and discarded.
	expect(capturedMaxBufferSize).toBe(6);
	expect(copied).toEqual(["frame-1", "frame-2", "frame-3", "frame-4"]);
	expect(closed).toEqual([]);

	// Completing one in-flight browser copy must unblock and copy the fifth frame.
	copyCompletions[0]?.resolve();
	for (let count = 0; count < 40 && copied.length < 5; count++) {
		await Promise.resolve();
	}
	expect(copied).toEqual([
		"frame-1",
		"frame-2",
		"frame-3",
		"frame-4",
		"frame-5",
	]);
	expect(closed).toEqual(["frame-1"]);

	for (const resolver of copyCompletions.slice(1)) {
		resolver.resolve();
	}
	await presenter.dispose();
	expect(closed).toEqual([
		"frame-1",
		"frame-2",
		"frame-3",
		"frame-4",
		"frame-5",
	]);
});
