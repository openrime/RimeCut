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
