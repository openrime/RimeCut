import { expect, spyOn, test } from "bun:test";
import { CanvasSource } from "mediabunny";
import { SceneExporter } from "./scene-exporter";
import { CanvasRenderer } from "./canvas-renderer";
import type { PreparedSceneFrame } from "./scene-frame-adapter";
import { compositorHost } from "./compositor/compositor-host";

test.each([
	"success",
	"encode-failure",
	"release-failure",
])("export retires borrowed sources after encoder and prepared release: %s", async (outcome) => {
	const originalCanvas = Object.getOwnPropertyDescriptor(
		globalThis,
		"OffscreenCanvas",
	);
	class Canvas {
		constructor(
			public width: number,
			public height: number,
		) {}
		getContext() {
			return {};
		}
	}
	Object.defineProperty(globalThis, "OffscreenCanvas", {
		configurable: true,
		writable: true,
		value: Canvas,
	});
	const events: string[] = [];
	const encoderEntered = Promise.withResolvers<void>();
	const encoderGate = Promise.withResolvers<void>();
	const prepared: PreparedSceneFrame = {
		frame: {
			width: 32,
			height: 16,
			time: 0,
			items: [],
			clear: { color: [0, 0, 0, 1] },
		},
		textures: [],
		diagnostics: [],
		audio: [],
		release() {
			events.push("prepared");
			if (outcome === "release-failure") throw new Error("prepared release");
		},
	};
	const surface = spyOn(compositorHost, "getSurfaceCanvas").mockReturnValue(
		new OffscreenCanvas(32, 16),
	);
	const initialize = spyOn(
		compositorHost,
		"ensureInitialized",
	).mockImplementation(() => {});
	let observedAwaitPresented: boolean | undefined;
	const render = spyOn(
		CanvasRenderer.prototype,
		"renderPrepared",
	).mockImplementation(async (_prepared, _onSubmitted, options) => {
		observedAwaitPresented = options?.awaitPresented;
		events.push("compose");
		return true;
	});
	const encode = spyOn(CanvasSource.prototype, "add").mockImplementation(
		async () => {
			events.push("encode-start");
			encoderEntered.resolve();
			await encoderGate.promise;
			events.push("encode-end");
			if (outcome === "encode-failure") throw new Error("encoder");
		},
	);
	let frameDone = false;
	const errors: string[] = [];
	try {
		const exporter = new SceneExporter({
			width: 32,
			height: 16,
			fps: { numerator: 30, denominator: 1 },
			format: "mp4",
			quality: "balanced",
			target: new WritableStream(),
			output: {
				filename: "test.mp4",
				mimeType: "video/mp4",
				byteLength: () => 0,
				toBlob: async () => new Blob(),
				close: async () => {},
				discard: async () => {},
			},
			prepareFrame: async () => prepared,
			afterFrame: async () => {
				events.push("retire");
			},
		});
		const result = exporter.export({
			controller: {
				nextActionJson: () =>
					JSON.stringify(
						frameDone
							? { kind: "complete", result: { status: "cancelled" } }
							: {
									kind: "frame",
									actionId: 1,
									ticks: 0,
									ptsUs: 0,
									durationUs: 33333,
								},
					),
				acknowledgeJson(value) {
					const ack = JSON.parse(value);
					if (ack.error) errors.push(ack.error);
					frameDone = true;
					return "{}";
				},
				requestCancel: () => "{}",
				snapshotJson: () => "{}",
			},
		});
		await encoderEntered.promise;
		expect(events).toEqual(["compose", "encode-start"]);
		encoderGate.resolve();
		await result;
		expect(events).toEqual([
			"compose",
			"encode-start",
			"encode-end",
			"prepared",
			"retire",
		]);
		expect(observedAwaitPresented).toBe(true);
		expect(errors).toHaveLength(outcome === "success" ? 0 : 1);
	} finally {
		surface.mockRestore();
		initialize.mockRestore();
		render.mockRestore();
		encode.mockRestore();
		if (originalCanvas)
			Object.defineProperty(globalThis, "OffscreenCanvas", originalCanvas);
		else Reflect.deleteProperty(globalThis, "OffscreenCanvas");
	}
});
