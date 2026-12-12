import type {
	TrackingMethod,
	TrackingMethodConfig,
	TrackingMethodResult,
} from "@rimecut/tracking-contract";
import {
	loadTrackingPluginWasm,
	notifyTrackingOnnxFrame,
} from "@rimecut/tracking-contract";
import { buildYoloTrackingResult } from "./yolo-result";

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

interface YoloTrackerWasmApi {
	init(model_url: string): Promise<void>;
	detect_and_track(canvas: HTMLCanvasElement): Promise<Float32Array>;
	detect_only(canvas: HTMLCanvasElement): Promise<Float32Array>;
	find_nearest_track(x: number, y: number): number | undefined;
	reset(): void;
	release(): void;
	free(): void;
}

export class YOLOTrackingMethod implements TrackingMethod {
	readonly kind = "shared" as const;
	private tracker: YoloTrackerWasmApi | null = null;
	private config: TrackingMethodConfig | null = null;
	private markerToTrackId = new Map<string, number>();
	private pendingBindings = new Map<string, { x: number; y: number }>();
	private latestResults = new Map<string, TrackingMethodResult>();
	private lastFrame = -1;
	private initialized = false;
	private busy = false;
	private initPromise: Promise<void> | null = null;

	// Rolling latency probe — measures wall-clock cost of one `detect_and_track`
	// call (canvas → wgpu preprocess → ORT WebGPU EP → f32 output → Rust
	// decode+NMS → serialize). Report every `LATENCY_REPORT_EVERY` frames as
	// mean / p50 / p95 / max over the last `LATENCY_WINDOW` frames. Keep both
	// numbers small so no visible cost at 30-60 fps tracking.
	private latencyRing: number[] = [];
	private latencyFrames = 0;
	private readonly LATENCY_WINDOW = 30;
	private readonly LATENCY_REPORT_EVERY = 30;

	async init(config: TrackingMethodConfig): Promise<void> {
		this.config = config;
		if (this.tracker && this.initialized) return;
		if (this.initPromise) return this.initPromise;
		this.initPromise = (async () => {
			try {
				const wasm = await loadTrackingPluginWasm();
				const YoloTrackerWasm = (wasm as Record<string, unknown>)
					.YoloTrackerWasm as new () => YoloTrackerWasmApi;
				const tracker = new YoloTrackerWasm();
				this.tracker = tracker;
				await tracker.init("/models/yolov8n.onnx");
				this.initialized = true;
			} catch (err) {
				this.tracker = null;
				this.initialized = false;
				console.error("[yolo-tracking] Failed to initialize:", err);
				throw err;
			}
		})();
		try {
			await this.initPromise;
		} finally {
			this.initPromise = null;
		}
	}

	async startTracking(
		markerId: string,
		position: { x: number; y: number },
	): Promise<void> {
		if (!this.tracker || !this.initialized) return;
		// ByteTracker may be empty before first detect. Store for deferred binding.
		this.pendingBindings.set(markerId, position);
	}

	stopTracking(markerId: string): void {
		this.markerToTrackId.delete(markerId);
		this.latestResults.delete(markerId);
	}

	consumeResult(markerId: string): TrackingMethodResult | null {
		const r = this.latestResults.get(markerId);
		if (r) this.latestResults.delete(markerId);
		return r ?? null;
	}

	async tick(): Promise<void> {
		if (!this.tracker || !this.initialized || !this.config) return;

		const { frame, time } = this.config.getFrame();
		if (frame === this.lastFrame) return;
		this.lastFrame = frame;

		// B. Kick the async detect. Skip if a previous detect is still in
		//    flight — the pending frame will just render via lookahead.
		if (this.busy) return;
		this.busy = true;
		const tracker = this.tracker;
		try {
			const canvas = await this.config.getSourceFrame();
			if (!canvas || !this.initialized || this.tracker !== tracker) return;
			const t0 = performance.now();
			const raw = await tracker.detect_and_track(canvas as HTMLCanvasElement);
			const dt = performance.now() - t0;
			this.recordLatency(dt);
			notifyTrackingOnnxFrame();
			const tracks = parseYoloTracks(raw);
			// C. Resolve pending bindings. Gated by a distance threshold
			//    (normalized coords, so 0.15 = 15% of the shorter axis)
			//    to reject binding to the wrong-side detection when YOLO
			//    misses the intended target on this frame — the next detect
			//    will retry. Users hate wrong bindings more than late ones.
			//    On panoramic sources x is periodic (ERP longitude wraps at
			//    1), so the marker→center delta takes the shortest way
			//    around the seam; a raw euclidean delta would read ~1.0 for
			//    a crossing that is actually ~0 apart and reject the bind.
			const BIND_MAX_DIST = 0.15;
			const periodicX = this.config.panoramic === true;
			if (this.pendingBindings.size > 0 && tracks.length > 0) {
				const stillPending = new Map<string, { x: number; y: number }>();
				for (const [markerId, pos] of this.pendingBindings) {
					let bestTrack: YoloTrack | null = null;
					let bestDist = Infinity;
					for (const t of tracks) {
						const tcx = (t.bbox[0] + t.bbox[2]) / 2;
						const tcy = (t.bbox[1] + t.bbox[3]) / 2;
						let dx = pos.x - tcx;
						if (periodicX) {
							dx = Math.abs(dx) % 1;
							if (dx > 0.5) dx = 1 - dx;
						}
						const dist = Math.hypot(dx, pos.y - tcy);
						if (dist < bestDist) {
							bestDist = dist;
							bestTrack = t;
						}
					}
					if (bestTrack && bestDist <= BIND_MAX_DIST) {
						this.markerToTrackId.set(markerId, bestTrack.trackId);
						console.log(
							"[yolo-tracking] bound %s → track %d (%s), dist=%s",
							markerId,
							bestTrack.trackId,
							COCO_CLASSES[bestTrack.classId] ?? "",
							bestDist.toFixed(3),
						);
					} else {
						// No good candidate this frame — keep pending for next detect.
						stillPending.set(markerId, pos);
					}
				}
				this.pendingBindings = stillPending;
			}

			for (const [markerId, boundTrackId] of this.markerToTrackId) {
				const track = tracks.find(
					(candidate) => candidate.trackId === boundTrackId,
				);
				if (!track) {
					this.latestResults.set(markerId, {
						frame,
						time,
						points: [{ x: 0, y: 0, status: 1, error: 1 }],
					});
					continue;
				}

				this.latestResults.set(
					markerId,
					buildYoloTrackingResult({
						frame,
						time,
						track,
						classLabel: COCO_CLASSES[track.classId] ?? `class${track.classId}`,
					}),
				);
			}
		} catch (err) {
			console.warn("[yolo-tracking] detect_and_track failed:", err);
		} finally {
			this.busy = false;
		}
	}

	async detectOnce(): Promise<
		Array<{
			trackId: number;
			bbox: [number, number, number, number];
			score: number;
			classId: number;
		}>
	> {
		if (!this.tracker || !this.initialized || !this.config) return [];
		const canvas = await this.config.getSourceFrame();
		if (!canvas) return [];
		try {
			const raw = await this.tracker.detect_only(canvas as HTMLCanvasElement);
			return parseDetections(raw);
		} catch (err) {
			console.warn("[yolo-tracking] detect_only failed:", err);
			return [];
		}
	}

	private recordLatency(dt: number): void {
		if (this.latencyRing.length >= this.LATENCY_WINDOW) {
			this.latencyRing.shift();
		}
		this.latencyRing.push(dt);
		this.latencyFrames++;
		// Log immediately on the first sample so we can see the value even if
		// playback stops before the window fills; then every REPORT_EVERY.
		if (
			this.latencyFrames !== 1 &&
			this.latencyFrames % this.LATENCY_REPORT_EVERY !== 0
		)
			return;

		const sorted = [...this.latencyRing].sort((a, b) => a - b);
		const n = sorted.length;
		if (n === 0) return;
		const mean = sorted.reduce((s, x) => s + x, 0) / n;
		const p = (q: number) => sorted[Math.min(n - 1, Math.floor(q * n))];
		console.log(
			`[yolo-tracking] detect latency over last ${n} frames: ` +
				`mean=${mean.toFixed(1)}ms p50=${p(0.5).toFixed(1)}ms ` +
				`p95=${p(0.95).toFixed(1)}ms max=${sorted[n - 1].toFixed(1)}ms`,
		);
	}

	dispose(): void {
		if (this.tracker) {
			try {
				this.tracker.release();
				this.tracker.free();
			} catch {
				// ignore
			}
		}
		this.tracker = null;
		this.initialized = false;
		this.markerToTrackId.clear();
		this.pendingBindings.clear();
		this.latestResults.clear();
		this.latencyRing.length = 0;
		this.latencyFrames = 0;
		this.config = null;
		this.lastFrame = -1;
		this.busy = false;
	}
}

interface YoloTrack {
	trackId: number;
	bbox: [number, number, number, number];
	score: number;
	classId: number;
}

function parseYoloTracks(raw: Float32Array): YoloTrack[] {
	const tracks: YoloTrack[] = [];
	for (let i = 0; i + 6 < raw.length; i += 7) {
		tracks.push({
			trackId: raw[i],
			bbox: [raw[i + 1], raw[i + 2], raw[i + 3], raw[i + 4]],
			score: raw[i + 5],
			classId: raw[i + 6],
		});
	}
	return tracks;
}

function parseDetections(raw: Float32Array): Array<{
	trackId: number;
	bbox: [number, number, number, number];
	score: number;
	classId: number;
}> {
	const dets: Array<{
		trackId: number;
		bbox: [number, number, number, number];
		score: number;
		classId: number;
	}> = [];
	for (let i = 0; i + 5 < raw.length; i += 6) {
		dets.push({
			trackId: -1,
			bbox: [raw[i], raw[i + 1], raw[i + 2], raw[i + 3]],
			score: raw[i + 4],
			classId: raw[i + 5],
		});
	}
	return dets;
}
