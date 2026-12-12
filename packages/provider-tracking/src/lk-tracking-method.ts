import { PlaybackTracker } from "./tracker-service";
import type {
	TrackingMethod,
	TrackingMethodConfig,
	TrackingMethodResult,
} from "@rimecut/tracking-contract";

export class LKTrackingMethod implements TrackingMethod {
	readonly kind = "per-marker" as const;
	private trackers = new Map<string, PlaybackTracker>();
	private config: TrackingMethodConfig | null = null;

	async init(config: TrackingMethodConfig): Promise<void> {
		this.config = config;
	}

	async startTracking(
		markerId: string,
		position: { x: number; y: number },
	): Promise<void> {
		if (!this.config) return;
		const tracker = new PlaybackTracker();
		await tracker.init(
			[position],
			this.config.canvasWidth,
			this.config.canvasHeight,
		);
		this.trackers.set(markerId, tracker);
	}

	stopTracking(markerId: string): void {
		const tracker = this.trackers.get(markerId);
		if (tracker) {
			tracker.reset();
			this.trackers.delete(markerId);
		}
	}

	consumeResult(markerId: string): TrackingMethodResult | null {
		const tracker = this.trackers.get(markerId);
		if (!tracker?.ready) return null;
		const raw = tracker.consumeResult();
		if (!raw || raw.points.length === 0) return null;
		return raw;
	}

	async tick(): Promise<void> {
		const config = this.config;
		if (!config || this.trackers.size === 0) return;
		const source = await config.getSourceFrame();
		if (!source || this.config !== config) return;
		const frame = config.getFrame();
		for (const tracker of this.trackers.values()) {
			tracker.processFrame(frame, source);
		}
	}

	dispose(): void {
		for (const tracker of this.trackers.values()) {
			tracker.reset();
		}
		this.trackers.clear();
		this.config = null;
	}
}
