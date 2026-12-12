import { invokeNative, invokeNativeBinary } from "../tauri/native-plugin";
import type {
	NativeTrackedBox as TrackedBox,
	TrackingInitOutcome,
} from "../tauri/tracking-protocol";
import type {
	TrackingMethod,
	TrackingMethodConfig,
	TrackingMethodResult,
} from "@rimecut/tracking-contract";

const COCO_CLASSES = [
	"person",
	"bicycle",
	"car",
	"motorcycle",
	"airplane",
	"bus",
	"train",
	"truck",
	"boat",
	"traffic light",
	"fire hydrant",
	"stop sign",
	"parking meter",
	"bench",
	"bird",
	"cat",
	"dog",
	"horse",
	"sheep",
	"cow",
	"elephant",
	"bear",
	"zebra",
	"giraffe",
	"backpack",
	"umbrella",
	"handbag",
	"tie",
	"suitcase",
	"frisbee",
	"skis",
	"snowboard",
	"sports ball",
	"kite",
	"baseball bat",
	"baseball glove",
	"skateboard",
	"surfboard",
	"tennis racket",
	"bottle",
	"wine glass",
	"cup",
	"fork",
	"knife",
	"spoon",
	"bowl",
	"banana",
	"apple",
	"sandwich",
	"orange",
	"broccoli",
	"carrot",
	"hot dog",
	"pizza",
	"donut",
	"cake",
	"chair",
	"couch",
	"potted plant",
	"bed",
	"dining table",
	"toilet",
	"tv",
	"laptop",
	"mouse",
	"remote",
	"keyboard",
	"cell phone",
	"microwave",
	"oven",
	"toaster",
	"sink",
	"refrigerator",
	"book",
	"clock",
	"vase",
	"scissors",
	"teddy bear",
	"hair drier",
	"toothbrush",
];
export interface NativeTrackingCommands {
	invoke: typeof invokeNative;
	invokeBinary: typeof invokeNativeBinary;
}

const defaultNativeTrackingCommands: NativeTrackingCommands = {
	invoke: invokeNative,
	invokeBinary: invokeNativeBinary,
};
const trackerInitializations = new WeakMap<
	NativeTrackingCommands,
	Promise<TrackingInitOutcome>
>();
const trackingFrameTransports = new WeakMap<
	NativeTrackingCommands,
	"binary" | "json"
>();

export const TRACKING_RGBA_BINARY_MAGIC = new Uint8Array([
	0x52, 0x46, 0x54, 0x31,
]);
export const TRACKING_RGBA_BINARY_HEADER_BYTES = 20;
export const TRACKING_RGBA_MAX_DIMENSION = 4096;
export const TRACKING_RGBA_MAX_BYTES = 32 * 1024 * 1024;

type RgbaReadback = { bytes: Uint8Array; width: number; height: number };

export function encodeTrackingRgbaBinaryV1(
	rgba: RgbaReadback,
	timestamp: number,
): Uint8Array {
	const { width, height, bytes } = rgba;
	if (
		!Number.isInteger(width) ||
		!Number.isInteger(height) ||
		width <= 0 ||
		height <= 0
	) {
		throw new Error("tracking RGBA dimensions must be positive integers");
	}
	if (
		width > TRACKING_RGBA_MAX_DIMENSION ||
		height > TRACKING_RGBA_MAX_DIMENSION
	) {
		throw new Error(
			`tracking RGBA dimensions exceed maximum ${TRACKING_RGBA_MAX_DIMENSION}x${TRACKING_RGBA_MAX_DIMENSION}`,
		);
	}
	if (!Number.isFinite(timestamp))
		throw new Error("tracking RGBA timestamp must be finite");
	const expectedBytes = width * height * 4;
	if (
		!Number.isSafeInteger(expectedBytes) ||
		expectedBytes > TRACKING_RGBA_MAX_BYTES
	) {
		throw new Error(
			`tracking RGBA payload exceeds maximum ${TRACKING_RGBA_MAX_BYTES} bytes`,
		);
	}
	if (bytes.byteLength !== expectedBytes)
		throw new Error(
			`tracking RGBA length ${bytes.byteLength} != expected ${expectedBytes}`,
		);
	const payload = new Uint8Array(
		TRACKING_RGBA_BINARY_HEADER_BYTES + expectedBytes,
	);
	payload.set(TRACKING_RGBA_BINARY_MAGIC);
	const header = new DataView(payload.buffer);
	header.setUint32(4, width, true);
	header.setUint32(8, height, true);
	header.setFloat64(12, timestamp, true);
	payload.set(bytes, TRACKING_RGBA_BINARY_HEADER_BYTES);
	return payload;
}

const trackingResultDecoder = new TextDecoder();
export function decodeTrackingRgbaBinaryV1(output: Uint8Array): TrackedBox[] {
	const value: unknown = JSON.parse(trackingResultDecoder.decode(output));
	if (!Array.isArray(value))
		throw new Error("tracking binary response must be a JSON array");
	return value as TrackedBox[];
}

function isTrackingBinaryCompatibilityError(error: unknown): boolean {
	const detail = error instanceof Error ? error.message : String(error);
	return /unknown(?: tracking)?(?: binary)? command|unsupported(?: binary)? command|binary.*(?:unsupported|unavailable|not implemented)/i.test(
		detail,
	);
}

async function invokeTrackingFrame(
	rgba: RgbaReadback,
	timestamp: number,
	commands: NativeTrackingCommands,
): Promise<TrackedBox[]> {
	if (trackingFrameTransports.get(commands) === "json") {
		return commands.invoke("tracking", "tracker_detect_rgba", {
			rgba: Array.from(rgba.bytes),
			width: rgba.width,
			height: rgba.height,
			timestamp,
		});
	}
	const payload = encodeTrackingRgbaBinaryV1(rgba, timestamp);
	try {
		const output = await commands.invokeBinary(
			"tracking",
			"tracker_detect_rgba_binary_v1",
			payload,
		);
		return decodeTrackingRgbaBinaryV1(output);
	} catch (error) {
		if (!isTrackingBinaryCompatibilityError(error)) throw error;
		trackingFrameTransports.set(commands, "json");
		return commands.invoke("tracking", "tracker_detect_rgba", {
			rgba: Array.from(rgba.bytes),
			width: rgba.width,
			height: rgba.height,
			timestamp,
		});
	}
}

function initializeNativeTracker(
	commands: NativeTrackingCommands,
): Promise<TrackingInitOutcome> {
	const existing = trackerInitializations.get(commands);
	if (existing) return existing;
	const initialization =
		typeof globalThis === "undefined" || !("__TAURI_INTERNALS__" in globalThis)
			? Promise.resolve<TrackingInitOutcome>({
					kind: "useWebFallback",
					failure: {
						code: "tauri_unavailable",
						stage: "initialization",
						message: "native tracking requires the Tauri host",
						attemptedBackend: "native",
					},
				})
			: commands
					.invoke("tracking", "tracker_initialize_v2")
					.catch((error: unknown) => ({
						kind: "useWebFallback" as const,
						failure: {
							code: "native_tracker_init_failed",
							stage: "initialization",
							message: error instanceof Error ? error.message : String(error),
							attemptedBackend: "native",
						},
					}));
	trackerInitializations.set(commands, initialization);
	return initialization;
}

export async function isNativeTrackerAvailable(
	commands: NativeTrackingCommands = defaultNativeTrackingCommands,
): Promise<boolean> {
	return (await initializeNativeTracker(commands)).kind === "ready";
}

/**
 * YOLOv8n tracker provided by the dynamic `tracking` plugin. Rust runs native
 * inference on its plugin-owned wgpu device; the ABI boundary carries RGBA
 * frames and JSON results rather than Rust or wgpu types.
 *
 * Frame source is the same preview canvas the wasm path uses. We read RGBA
 * via a scaled OffscreenCanvas (`getImageData`), then IPC it as a byte
 * buffer to `tracker_detect_rgba`. Rust uploads to a wgpu texture on its
 * own device and runs the shared `PreprocessPipeline` + native ORT.
 *
 * Downsample cap keeps the IPC + upload cost bounded. YOLOv8n's input is
 * 640×640 anyway — feeding 4K straight through wastes 25× the bandwidth
 * and gains no detection accuracy.
 */
export class NativeYOLOTrackingMethod implements TrackingMethod {
	readonly kind = "shared" as const;
	private config: TrackingMethodConfig | null = null;
	private markerToTrackId = new Map<string, number>();
	private pendingBindings = new Map<string, { x: number; y: number }>();
	private latestResults = new Map<string, TrackingMethodResult>();
	private lastFrame = -1;
	private initialized = false;
	private busy = false;
	private resolvedEp: string | null = null;

	// Scratch canvas for the RGBA read. Reused across frames to avoid
	// allocation churn; resized on first hit + on canvas-size change.
	private scratchCanvas: OffscreenCanvas | null = null;
	private scratchCtx: OffscreenCanvasRenderingContext2D | null = null;
	// Downsample cap. Preview canvas is often 4K; YOLOv8n consumes 640 anyway.
	// 960 leaves a bit of headroom for letterbox padding without losing detail.
	private readonly MAX_READBACK_DIM = 960;

	// Rolling latency probe — matches the wasm-side probe format so the two
	// paths can be compared directly in devtools.
	private latencyRing: number[] = [];
	private latencyFrames = 0;

	private readonly LATENCY_WINDOW = 30;
	private readonly LATENCY_REPORT_EVERY = 30;

	constructor(
		private readonly commands: NativeTrackingCommands = defaultNativeTrackingCommands,
	) {}

	async init(config: TrackingMethodConfig): Promise<void> {
		this.config = config;
		const outcome = await initializeNativeTracker(this.commands);
		if (outcome.kind !== "ready") {
			throw new Error(
				`native tracking unavailable: ${outcome.failure.message}`,
			);
		}
		this.resolvedEp =
			outcome.resolvedBackend.accelerator ??
			outcome.resolvedBackend.backendKind;
		this.initialized = true;
		console.log(
			`[native-yolo-tracking] ready on ${this.resolvedEp} (max readback ${this.MAX_READBACK_DIM}px)`,
		);
	}

	async startTracking(
		markerId: string,
		position: { x: number; y: number },
	): Promise<void> {
		if (!this.initialized) return;
		this.pendingBindings.set(markerId, position);
	}

	stopTracking(markerId: string): void {
		this.markerToTrackId.delete(markerId);
		this.latestResults.delete(markerId);
	}

	consumeResult(markerId: string): TrackingMethodResult | null {
		const result = this.latestResults.get(markerId);
		if (result) this.latestResults.delete(markerId);
		return result ?? null;
	}

	async tick(): Promise<void> {
		if (!this.initialized || !this.config) return;
		if (this.busy) return;

		const { frame, time } = this.config.getFrame();
		if (frame === this.lastFrame) return;
		this.lastFrame = frame;
		this.busy = true;

		try {
			const canvas = await this.config.getSourceFrame();
			if (!canvas) return;
			const rgba = this.readRgba(canvas);
			if (!rgba) return;

			const t0 = performance.now();
			const detections = await invokeTrackingFrame(rgba, time, this.commands);
			const dt = performance.now() - t0;
			this.recordLatency(dt);

			this.bindPendingMarkers(detections);
			this.applyToLatestResults(detections, frame, time);
		} catch (err) {
			console.warn("[native-yolo-tracking] tracker_detect_rgba failed:", err);
		} finally {
			this.busy = false;
		}
	}

	private readRgba(canvas: CanvasImageSource): {
		bytes: Uint8Array;
		width: number;
		height: number;
	} | null {
		const srcW = "width" in canvas ? Number(canvas.width) : 0;
		const srcH = "height" in canvas ? Number(canvas.height) : 0;
		if (srcW === 0 || srcH === 0) return null;

		// Downsample to a bounded box (aspect-preserving). YOLOv8n runs at
		// 640 internally; going above ~960 wastes bandwidth for no accuracy.
		const scale = Math.min(1, this.MAX_READBACK_DIM / Math.max(srcW, srcH));
		const w = Math.max(1, Math.round(srcW * scale));
		const h = Math.max(1, Math.round(srcH * scale));

		if (
			!this.scratchCanvas ||
			this.scratchCanvas.width !== w ||
			this.scratchCanvas.height !== h
		) {
			this.scratchCanvas = new OffscreenCanvas(w, h);
			this.scratchCtx = this.scratchCanvas.getContext("2d", {
				willReadFrequently: true,
			});
		}
		const ctx = this.scratchCtx;
		if (!ctx) return null;

		ctx.drawImage(canvas, 0, 0, srcW, srcH, 0, 0, w, h);
		const imageData = ctx.getImageData(0, 0, w, h);
		// getImageData returns Uint8ClampedArray; give the underlying buffer
		// to the caller as a Uint8Array so the IPC serializer sees plain bytes.
		return {
			bytes: new Uint8Array(
				imageData.data.buffer,
				imageData.data.byteOffset,
				imageData.data.byteLength,
			),
			width: w,
			height: h,
		};
	}

	private bindPendingMarkers(detections: TrackedBox[]): void {
		if (this.pendingBindings.size === 0 || detections.length === 0) return;
		for (const [markerId, pos] of this.pendingBindings) {
			let bestTrack: TrackedBox | null = null;
			let bestDist = Infinity;
			for (const t of detections) {
				const tcx = (t.bbox[0] + t.bbox[2]) / 2;
				const tcy = (t.bbox[1] + t.bbox[3]) / 2;
				const dist = Math.hypot(pos.x - tcx, pos.y - tcy);
				if (dist < bestDist) {
					bestDist = dist;
					bestTrack = t;
				}
			}
			if (bestTrack) {
				this.markerToTrackId.set(markerId, bestTrack.track_id);
				console.log(
					"[native-yolo-tracking] bound %s → track %d (%s)",
					markerId,
					bestTrack.track_id,
					COCO_CLASSES[bestTrack.class_id] ?? "",
				);
			}
		}
		this.pendingBindings.clear();
	}

	private applyToLatestResults(
		detections: TrackedBox[],
		frame: number,
		time: number,
	): void {
		for (const [markerId, boundTrackId] of this.markerToTrackId) {
			const track = detections.find((t) => t.track_id === boundTrackId);
			if (track) {
				this.latestResults.set(markerId, {
					frame,
					time,
					points: [
						{
							x: (track.bbox[0] + track.bbox[2]) / 2,
							y: (track.bbox[1] + track.bbox[3]) / 2,
							status: 0,
							error: 0,
						},
					],
					bbox: track.bbox,
					classLabel: COCO_CLASSES[track.class_id] ?? `class${track.class_id}`,
					trackId: track.track_id,
				});
			} else {
				this.latestResults.set(markerId, {
					frame,
					time,
					points: [{ x: 0, y: 0, status: 1, error: 1 }],
				});
			}
		}
	}

	private recordLatency(dt: number): void {
		if (this.latencyRing.length >= this.LATENCY_WINDOW) {
			this.latencyRing.shift();
		}
		this.latencyRing.push(dt);
		this.latencyFrames++;
		if (
			this.latencyFrames !== 1 &&
			this.latencyFrames % this.LATENCY_REPORT_EVERY !== 0
		) {
			return;
		}
		const sorted = [...this.latencyRing].sort((a, b) => a - b);
		const n = sorted.length;
		if (n === 0) return;
		const mean = sorted.reduce((s, x) => s + x, 0) / n;
		const p = (q: number) => sorted[Math.min(n - 1, Math.floor(q * n))];
		console.log(
			`[native-yolo-tracking] detect latency over last ${n} frames: ` +
				`mean=${mean.toFixed(1)}ms p50=${p(0.5).toFixed(1)}ms ` +
				`p95=${p(0.95).toFixed(1)}ms max=${sorted[n - 1].toFixed(1)}ms ` +
				`(${this.resolvedEp})`,
		);
	}

	dispose(): void {
		void this.commands.invoke("tracking", "tracker_reset").catch(() => {});
		this.initialized = false;
		this.markerToTrackId.clear();
		this.pendingBindings.clear();
		this.latestResults.clear();
		this.latencyRing.length = 0;
		this.latencyFrames = 0;
		this.config = null;
	}
}
