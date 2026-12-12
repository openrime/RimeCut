import type { CapabilityLookup } from "@rimecut/api";
import type {
	TrackerProvider,
	TrackerUpdate,
	TrackingFrameInput,
	TrackingMethod,
	TrackingMethodConfig,
	TrackingMethodMenuOption,
	TrackingMethodResult,
	TrackedPoint,
} from "@rimecut/tracking-contract";

/** Resolve the capability provider that owns an exact tracking algorithm id. */
export function resolveTrackingProvider(
	lookup: CapabilityLookup,
	algorithmId: string,
): TrackerProvider | undefined {
	const providers = lookup.getAll?.("compute.tracking.track/v1") ?? [];
	return providers.find((provider) =>
		provider.supportedAlgorithms.includes(algorithmId),
	);
}

/** Return provider-owned tracking menu entries, if the capability is present. */
export function getTrackingCapabilityMenuOptions(
	lookup: CapabilityLookup,
): readonly TrackingMethodMenuOption[] {
	const providers = lookup.getAll?.("compute.tracking.track/v1") ?? [];
	const options: TrackingMethodMenuOption[] = [];
	const seen = new Set<string>();
	for (const provider of providers) {
		for (const option of provider.menuOptions ?? []) {
			if (seen.has(option.algorithmId)) continue;
			seen.add(option.algorithmId);
			options.push(option);
		}
	}
	return options;
}
function normalizeUpdatePoints(update: TrackerUpdate): TrackedPoint[] {
	if (update.points) return [...update.points];
	if (update.bbox) {
		return [
			{
				x: update.bbox.x + update.bbox.width / 2,
				y: update.bbox.y + update.bbox.height / 2,
				status: update.lost ? 1 : 0,
				error: update.lost ? 1 : 0,
			},
		];
	}
	if (update.lost) return [{ x: 0, y: 0, status: 1, error: 1 }];
	return [];
}

/** Adapts a capability TrackerProvider to the legacy UI method lifecycle. */
export function createTrackingMethodFromProvider(
	provider: TrackerProvider,
	algorithm: string,
): TrackingMethod {
	const targetIds = new Set<string>();
	const results = new Map<string, TrackingMethodResult>();
	let config: TrackingMethodConfig | null = null;
	let lastFrame: number | null = null;
	let inFlight = false;
	let latestStep = 0;
	let generation = 0;
	let disposed = false;

	return {
		kind: "shared",
		async init(nextConfig) {
			config = nextConfig;
			generation += 1;
			disposed = false;
			await provider.init({
				algorithm,
				canvasWidth: nextConfig.canvasWidth,
				canvasHeight: nextConfig.canvasHeight,
			});
		},
		async startTracking(markerId, position) {
			targetIds.add(markerId);
			await provider.addTarget({ targetId: markerId, point: position });
		},
		stopTracking(markerId) {
			targetIds.delete(markerId);
			provider.removeTarget(markerId);
			results.delete(markerId);
		},
		consumeResult(markerId) {
			const result = results.get(markerId) ?? null;
			results.delete(markerId);
			return result;
		},
		tick() {
			if (!config || disposed || inFlight || targetIds.size === 0) {
				return Promise.resolve();
			}
			const frame = config.getFrame();
			// The UI rAF loop can run faster than the source. Submit at most
			// once per source frame; inference must never block the playback tick.
			if (lastFrame !== null && frame.frame === lastFrame) {
				return Promise.resolve();
			}
			lastFrame = frame.frame;
			inFlight = true;
			const stepId = ++latestStep;
			void (async () => {
				try {
					const source = await config?.getSourceFrame();
					if (!source || disposed || !config) return;
					const input: TrackingFrameInput = {
						source,
						frame: frame.frame,
						time: frame.time,
						generation,
						coordinateSpace: config.panoramic ? "stabilized-erp" : "preview",
						canvasWidth: config.canvasWidth,
						canvasHeight: config.canvasHeight,
						panoramic: config.panoramic,
					};
					const updates = await provider.step(input);
					if (disposed || stepId !== latestStep) return;
					for (const update of updates) {
						if (!targetIds.has(update.targetId)) continue;
						results.set(update.targetId, {
							frame: update.frame,
							time: update.time,
							points: normalizeUpdatePoints(update),
							bbox: update.bbox
								? [
										update.bbox.x,
										update.bbox.y,
										update.bbox.x + update.bbox.width,
										update.bbox.y + update.bbox.height,
									]
								: undefined,
						});
					}
				} catch (error) {
					if (!disposed) console.warn("[tracking] provider step failed", error);
				} finally {
					inFlight = false;
				}
			})();
			return Promise.resolve();
		},
		dispose() {
			disposed = true;
			generation += 1;
			latestStep += 1;
			inFlight = false;
			provider.dispose();
			targetIds.clear();
			results.clear();
			config = null;
			lastFrame = null;
		},
	};
}
