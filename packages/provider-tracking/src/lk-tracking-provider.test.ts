import { afterEach, beforeEach, expect, test } from "bun:test";
import { setTrackingWasmAccessor } from "@rimecut/tracking-contract";
import { LkTrackerProvider } from "./lk-tracking-provider";

const originalOffscreenCanvas = globalThis.OffscreenCanvas;

beforeEach(() => {
	class FakeOffscreenCanvas {
		readonly width: number;
		readonly height: number;

		constructor(width: number, height: number) {
			this.width = width;
			this.height = height;
		}

		getContext() {
			return {
				drawImage() {},
				getImageData: () => ({
					data: new Uint8ClampedArray(this.width * this.height * 4),
				}),
			};
		}
	}
	Object.defineProperty(globalThis, "OffscreenCanvas", {
		configurable: true,
		value: FakeOffscreenCanvas,
	});
});

afterEach(() => {
	Object.defineProperty(globalThis, "OffscreenCanvas", {
		configurable: true,
		value: originalOffscreenCanvas,
	});
});

test("LK advances exactly once per provider step without a self-driven timer", async () => {
	let trackCalls = 0;
	let sourceReads = 0;
	let scheduledTimers = 0;
	const originalSetTimeout = globalThis.setTimeout;
	globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
		scheduledTimers += 1;
		return originalSetTimeout(...args);
	}) as typeof setTimeout;
	setTrackingWasmAccessor(async () => ({
		LkTrackerWasm: class {
			set_points() {}
			track() {
				trackCalls += 1;
				return trackCalls === 1
					? new Float32Array()
					: new Float32Array([64, 32, 0, 0.25]);
			}
			free() {}
		},
	}));

	try {
		const provider = new LkTrackerProvider();
		await provider.init({
			algorithm: "lk",
			canvasWidth: 640,
			canvasHeight: 320,
		});
		await provider.addTarget({ targetId: "marker", point: { x: 0.1, y: 0.1 } });

		const source = {} as CanvasImageSource;
		const step = (frame: number) =>
			provider.step({
				source: (() => {
					sourceReads += 1;
					return source;
				})(),
				frame,
				time: frame / 30,
				generation: 1,
				coordinateSpace: "preview",
				canvasWidth: 640,
				canvasHeight: 320,
			});

		expect(await step(1)).toEqual([]);
		expect(await step(2)).toEqual([
			{
				targetId: "marker",
				frame: 2,
				time: 2 / 30,
				points: [{ x: 0.1, y: 0.1, status: 0, error: 0.25 }],
				confidence: 1,
				lost: false,
			},
		]);
		expect(trackCalls).toBe(2);
		expect(sourceReads).toBe(2);
		expect(scheduledTimers).toBe(0);
		provider.dispose();
	} finally {
		globalThis.setTimeout = originalSetTimeout;
	}
});
