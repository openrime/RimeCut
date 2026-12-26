import type { CapabilityProvider } from "@rimecut/api";
import type {
	TrackerInit,
	TrackerProvider,
	TrackerSeed,
	TrackerUpdate,
	TrackingFrameInput,
} from "@rimecut/tracking-contract";
import { LKTrackingMethod } from "./lk-tracking-method";

/** Adapts the public LK TrackingMethod to compute.tracking.track/v1. */
export class LkTrackerProvider implements TrackerProvider {
	readonly supportedAlgorithms = ["lk"] as const;
	readonly menuOptions = [
		{
			algorithmId: "lk",
			label: "provider.tracking.model.lk_short",
			targetKind: "point" as const,
		},
	] as const;
	private readonly method = new LKTrackingMethod();
	private readonly targets = new Set<string>();
	private input: TrackingFrameInput | null = null;

	async init(options: TrackerInit): Promise<void> {
		await this.method.init({
			canvasWidth: options.canvasWidth,
			canvasHeight: options.canvasHeight,
			getFrame: () => ({
				frame: this.input?.frame ?? -1,
				time: this.input?.time ?? 0,
			}),
			getSourceFrame: () => this.input?.source ?? null,
		});
	}

	async addTarget(seed: TrackerSeed): Promise<void> {
		const point =
			seed.point ??
			(seed.bbox
				? {
						x: seed.bbox.x + seed.bbox.width / 2,
						y: seed.bbox.y + seed.bbox.height / 2,
					}
				: null);
		if (!point) {
			throw new Error(
				`tracking target "${seed.targetId}" has no point or bbox`,
			);
		}
		this.targets.add(seed.targetId);
		await this.method.startTracking(seed.targetId, point);
	}

	removeTarget(targetId: string): void {
		this.targets.delete(targetId);
		this.method.stopTracking(targetId);
	}

	async step(request: TrackingFrameInput): Promise<readonly TrackerUpdate[]> {
		this.input = request;
		await this.method.tick();
		const updates: TrackerUpdate[] = [];
		for (const targetId of this.targets) {
			const result = this.method.consumeResult(targetId);
			if (!result) continue;
			const lost = result.points.every((point) => point.status !== 0);
			updates.push({
				targetId,
				frame: result.frame,
				time: result.time,
				points: result.points,
				confidence: lost ? 0 : 1,
				lost,
			});
		}
		return updates;
	}

	dispose(): void {
		this.method.dispose();
		this.targets.clear();
		this.input = null;
	}
}

export const trackingProvider: CapabilityProvider<"compute.tracking.track/v1"> =
	{
		providerId: "org.rimecut.tracking",
		capability: "compute.tracking.track/v1",
		implementation: new LkTrackerProvider(),
		source: "manifest",
	};
