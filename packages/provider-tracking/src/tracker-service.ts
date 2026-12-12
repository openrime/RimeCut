import {
	loadTrackingPluginWasm,
	type TrackedPoint as SharedTrackedPoint,
	type TrackingFrameResult as SharedTrackingFrameResult,
} from "@rimecut/tracking-contract";

type TrackedPoint = SharedTrackedPoint;
export type TrackingFrameResult = SharedTrackingFrameResult;

/** Shape of LkTrackerWasm from an optional WASM plugin module. */
interface LkTrackerWasmApi {
	set_points(points: Float32Array): void;
	track(pixels: Uint8Array, width: number, height: number): Float32Array;
	free(): void;
}

interface LkTrackingWasmModule {
	readonly LkTrackerWasm: new () => LkTrackerWasmApi;
}

let wasmModule: LkTrackingWasmModule | null = null;

function hasLkTracker(value: unknown): value is LkTrackingWasmModule {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof Reflect.get(value, "LkTrackerWasm") === "function"
	);
}

async function initWasm(): Promise<LkTrackingWasmModule | null> {
	if (wasmModule) return wasmModule;
	try {
		const imported: unknown = await loadTrackingPluginWasm();
		if (!hasLkTracker(imported)) return null;
		wasmModule = imported;
		return wasmModule;
	} catch (err) {
		console.warn("[tracking] Failed to load tracking plugin WASM", err);
		return null;
	}
}

/** LK consumer for the independent tracking frame pipe. */
export class PlaybackTracker {
	private tracker: LkTrackerWasmApi | null = null;
	private trackWidth = 0;
	private trackHeight = 0;
	private lastCapturedFrame = -1;
	private _ready = false;
	/** Persistent 2D scratch canvas for getImageData readback (640p) */
	private scratchCanvas: OffscreenCanvas | null = null;
	private scratchCtx: OffscreenCanvasRenderingContext2D | null = null;
	/** Result produced by the most recent explicit provider step. */
	private pendingResult: TrackingFrameResult | null = null;

	get ready() {
		return this._ready;
	}
	get lastFrame() {
		return this.lastCapturedFrame;
	}

	async init(
		points: Array<{ x: number; y: number }>,
		canvasWidth: number,
		canvasHeight: number,
	) {
		const wasm = await initWasm();
		if (!wasm) {
			throw new Error("LkTrackerWasm not available");
		}

		this.tracker = new wasm.LkTrackerWasm();
		this.trackWidth = Math.min(canvasWidth, 640);
		this.trackHeight = Math.round(
			this.trackWidth * (canvasHeight / canvasWidth),
		);

		this.scratchCanvas = new OffscreenCanvas(this.trackWidth, this.trackHeight);
		const scratchCtx = this.scratchCanvas.getContext("2d", {
			willReadFrequently: true,
		});
		if (!scratchCtx) throw new Error("Tracking canvas context unavailable");
		this.scratchCtx = scratchCtx;

		const flatPoints = new Float32Array(points.length * 2);
		for (let i = 0; i < points.length; i++) {
			flatPoints[i * 2] = points[i].x * this.trackWidth;
			flatPoints[i * 2 + 1] = points[i].y * this.trackHeight;
		}
		this.tracker.set_points(flatPoints);
		this.lastCapturedFrame = -1;
		this.pendingResult = null;
		this._ready = true;

		console.log(
			"[tracking] tracker init: %dx%d, %d points",
			this.trackWidth,
			this.trackHeight,
			points.length,
		);
	}

	/** Process one producer-supplied frame. The provider owns cadence. */
	processFrame(
		frame: { readonly frame: number; readonly time: number },
		source: CanvasImageSource,
	): void {
		const tracker = this.tracker;
		const scratchCtx = this.scratchCtx;
		if (
			!this._ready ||
			!tracker ||
			!scratchCtx ||
			frame.frame <= this.lastCapturedFrame
		) {
			return;
		}

		scratchCtx.drawImage(source, 0, 0, this.trackWidth, this.trackHeight);
		const imageData = scratchCtx.getImageData(
			0,
			0,
			this.trackWidth,
			this.trackHeight,
		);
		const pixels = new Uint8Array(imageData.data.buffer);
		const raw = tracker.track(pixels, this.trackWidth, this.trackHeight);
		this.lastCapturedFrame = frame.frame;

		if (raw.length === 0) return;

		const points: TrackedPoint[] = [];
		for (let i = 0; i < raw.length; i += 4) {
			points.push({
				x: raw[i] / this.trackWidth,
				y: raw[i + 1] / this.trackHeight,
				status: raw[i + 2],
				error: raw[i + 3],
			});
		}
		this.pendingResult = { ...frame, points };
	}

	/**
	 * Consume the tracking result from the previous processing cycle.
	 * Returns null if no result is pending.
	 */
	consumeResult(): TrackingFrameResult | null {
		const result = this.pendingResult;
		this.pendingResult = null;
		return result;
	}

	reset() {
		this.lastCapturedFrame = -1;
		this._ready = false;
		this.pendingResult = null;
		this.scratchCanvas = null;
		this.scratchCtx = null;
		if (this.tracker) {
			try {
				this.tracker.free();
			} catch {}
			this.tracker = null;
		}
	}
}
