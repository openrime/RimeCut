import type {
	TrackerProvider,
	TrackerSeed,
	TrackerUpdate,
	TrackingFrameInput,
} from "@rimecut/tracking-contract";
import {
	incrementCounter,
	isRenderPerfEnabled,
	recordSpan,
} from "@/lib/diagnostics/render-perf";

export function timelineTicksToTrackingFrame(
	timeTicks: number,
	frameRate: number,
	ticksPerSecond: number,
): number {
	if (
		!Number.isFinite(timeTicks) ||
		!Number.isFinite(frameRate) ||
		!Number.isFinite(ticksPerSecond) ||
		frameRate <= 0 ||
		ticksPerSecond <= 0
	)
		return 0;
	return Math.max(0, Math.round((timeTicks / ticksPerSecond) * frameRate));
}

export interface WorkerTrackingConfiguration {
	readonly algorithm: string;
	readonly mediaId: string;
	/** Timeline element whose media feeds tracking; not part of provider identity. */
	readonly elementId: string;
	readonly canvasWidth: number;
	readonly canvasHeight: number;
	readonly frameRate: number;
	readonly timelineTicksPerSecond: number;
	readonly panoramic: boolean;
	readonly targets: readonly TrackerSeed[];
}

export interface WorkerTrackingFrame {
	readonly frame: number;
	readonly time: number;
	/** Decoded source PTS when the selected media producer exposes it. */
	readonly sourcePtsUs?: number;
	readonly getSource: () => Promise<CanvasImageSource | null>;
}

interface PendingTrackingFrame {
	readonly frame: WorkerTrackingFrame;
	readonly generation: number;
	readonly resolve: (updates: readonly TrackerUpdate[]) => void;
}

/** Owns one active tracking provider inside the headless render Worker. */
export class WorkerTrackingController {
	private provider: TrackerProvider | null = null;
	private configuration: WorkerTrackingConfiguration | null = null;
	private readonly targets = new Map<string, TrackerSeed>();
	private stepInFlight = false;
	private pendingStep: Promise<void> | null = null;
	private lastSubmittedFrame = -1;
	private queuedStep: PendingTrackingFrame | null = null;
	private generation = 0;
	private configurationRevision = 0;
	private configurationPending = 0;
	private disposed = false;
	private disposal: Promise<void> | null = null;
	private targetSyncQueue: Promise<void> = Promise.resolve();
	private targetSyncPending = 0;
	private targetConfigurationPending = 0;
	private targetConfigurationEpoch = 0;
	private targetSyncEpoch = 0;
	private configurationQueue: Promise<void> = Promise.resolve();
	private readonly providerInitQueues = new WeakMap<
		TrackerProvider,
		Promise<void>
	>();

	constructor(
		private readonly resolveProvider: () => TrackerProvider | undefined,
	) {}

	/** Latest accepted configuration; the render leg reads elementId/panoramic from it. */
	get activeConfiguration(): WorkerTrackingConfiguration | null {
		return this.configuration;
	}

	configure(configuration: WorkerTrackingConfiguration): Promise<void> {
		if (this.disposed) {
			return Promise.reject(new Error("tracking controller is disposed"));
		}
		const revision = ++this.configurationRevision;
		this.configurationPending += 1;
		const operation = this.configurationQueue
			.catch(() => undefined)
			.then(() => {
				if (revision !== this.configurationRevision) return;
				return this.applyConfiguration(configuration, revision);
			})
			.finally(() => {
				this.configurationPending -= 1;
			});
		this.configurationQueue = operation.catch(() => undefined);
		return operation;
	}

	private async applyConfiguration(
		configuration: WorkerTrackingConfiguration,
		revision: number,
	): Promise<void> {
		const identityChanged =
			this.provider === null ||
			this.configuration === null ||
			this.configuration.algorithm !== configuration.algorithm ||
			this.configuration.mediaId !== configuration.mediaId ||
			this.configuration.canvasWidth !== configuration.canvasWidth ||
			this.configuration.canvasHeight !== configuration.canvasHeight ||
			this.configuration.frameRate !== configuration.frameRate ||
			this.configuration.timelineTicksPerSecond !==
				configuration.timelineTicksPerSecond ||
			this.configuration.panoramic !== configuration.panoramic;
		const targetsNeedSync =
			!identityChanged &&
			(this.targetSyncPending > 0 ||
				configuration.targets.length !== this.targets.size ||
				configuration.targets.some(
					(target) =>
						JSON.stringify(this.targets.get(target.targetId)) !==
						JSON.stringify(target),
				));
		if (identityChanged) {
			await this.resetProviderSettled();
			if (revision !== this.configurationRevision) return;
			const generation = this.generation;
			// The lease lookup races the session-open provider-set activation on
			// freshly reopened projects: applyConfiguration can reach this point
			// while selectProvider's acquire/activate/bind chain is still settling.
			// resolveProvider is a synchronous WeakMap read; retry once after a
			// microtask bounce before declaring the lease unavailable.
			let provider = this.resolveProvider();
			if (!provider) {
				await Promise.resolve();
				if (revision !== this.configurationRevision) return;
				provider = this.resolveProvider();
			}
			if (!provider) {
				throw new Error("tracking provider lease is unavailable");
			}
			await this.queueProviderInitialization(provider, async () => {
				if (
					generation !== this.generation ||
					revision !== this.configurationRevision
				) {
					return;
				}
				if (!provider.supportedAlgorithms.includes(configuration.algorithm)) {
					provider.dispose();
					throw new Error(
						`selected tracking provider does not support algorithm "${configuration.algorithm}"`,
					);
				}
				try {
					await provider.init({
						algorithm: configuration.algorithm,
						canvasWidth: configuration.canvasWidth,
						canvasHeight: configuration.canvasHeight,
					});
				} catch (error) {
					try {
						provider.dispose();
					} catch {}
					throw error;
				}
				if (
					generation !== this.generation ||
					revision !== this.configurationRevision
				) {
					provider.dispose();
					return;
				}
				this.provider = provider;
			});
		} else if (targetsNeedSync) {
			await this.applyTargetConfiguration(configuration, revision);
			return;
		}
		const provider = this.provider;
		if (!provider || revision !== this.configurationRevision) return;
		if (identityChanged || targetsNeedSync) {
			await this.queueTargetSync(configuration.targets, revision, provider);
			if (
				revision !== this.configurationRevision ||
				provider !== this.provider
			) {
				return;
			}
		}
		this.configuration = configuration;
	}

	private async applyTargetConfiguration(
		configuration: WorkerTrackingConfiguration,
		revision: number,
	): Promise<void> {
		const configurationEpoch = this.targetConfigurationEpoch;
		this.targetConfigurationPending += 1;
		try {
			const generation = ++this.generation;
			this.clearQueuedStep();
			await this.settle();
			if (
				generation !== this.generation ||
				revision !== this.configurationRevision
			) {
				return;
			}
			this.stepInFlight = false;
			this.pendingStep = null;
			this.lastSubmittedFrame = -1;
			const provider = this.provider;
			if (!provider) return;
			await this.queueTargetSync(configuration.targets, revision, provider);
			if (
				revision !== this.configurationRevision ||
				provider !== this.provider
			) {
				return;
			}
			this.configuration = configuration;
		} finally {
			if (configurationEpoch === this.targetConfigurationEpoch) {
				this.targetConfigurationPending -= 1;
			}
		}
	}

	submit(frame: WorkerTrackingFrame): Promise<readonly TrackerUpdate[]> | null {
		const provider = this.provider;
		const configuration = this.configuration;

		if (
			!provider ||
			!configuration ||
			this.configurationPending > 0 ||
			this.targetSyncPending > 0 ||
			this.targetConfigurationPending > 0 ||
			this.targets.size === 0
		)
			return null;
		if (frame.frame === this.lastSubmittedFrame) {
			incrementCounter({ name: "tracking.duplicateFrameSkipped" });
			return null;
		}
		this.lastSubmittedFrame = frame.frame;
		const generation = this.generation;
		if (this.stepInFlight) {
			if (this.queuedStep) {
				incrementCounter({ name: "tracking.latestFrameReplaced" });
			}
			this.clearQueuedStep();
			return new Promise<readonly TrackerUpdate[]>((resolve) => {
				this.queuedStep = { frame, generation, resolve };
			});
		}
		return this.startStep(frame, provider, configuration, generation);
	}

	private startStep(
		frame: WorkerTrackingFrame,
		provider: TrackerProvider,
		configuration: WorkerTrackingConfiguration,
		generation: number,
	): Promise<readonly TrackerUpdate[]> {
		this.stepInFlight = true;
		const sourcePerfEnabled = isRenderPerfEnabled();
		const sourceStarted = sourcePerfEnabled ? performance.now() : 0;
		const completion = frame
			.getSource()
			.then((source) => {
				if (sourcePerfEnabled) {
					recordSpan({
						name: configuration.panoramic
							? "tracking.source.panorama"
							: "tracking.source.normal",
						durationMs: performance.now() - sourceStarted,
					});
				}
				if (!source || generation !== this.generation) return [];
				const request: TrackingFrameInput = {
					frame: frame.frame,
					time: frame.time,
					...(frame.sourcePtsUs === undefined
						? {}
						: { sourcePtsUs: frame.sourcePtsUs }),
					generation,
					coordinateSpace: configuration.panoramic
						? "stabilized-erp"
						: "preview",
					canvasWidth: configuration.canvasWidth,
					canvasHeight: configuration.canvasHeight,
					panoramic: configuration.panoramic,
					source,
				};
				const providerPerfEnabled = isRenderPerfEnabled();
				const providerStarted = providerPerfEnabled ? performance.now() : 0;
				return provider.step(request).then(
					(updates) => {
						if (providerPerfEnabled) {
							recordSpan({
								name: "tracking.providerStep",
								durationMs: performance.now() - providerStarted,
							});
						}
						return updates;
					},
					(error: unknown) => {
						if (providerPerfEnabled) {
							recordSpan({
								name: "tracking.providerStep",
								durationMs: performance.now() - providerStarted,
							});
						}
						throw error;
					},
				);
			})
			.then((updates) => {
				if (generation !== this.generation) return [];
				return updates;
			})
			.catch((error: unknown) => {
				if (generation === this.generation) {
					console.warn("[tracking] worker provider step failed", error);
				}
				return [] as readonly TrackerUpdate[];
			})
			.finally(() => {
				if (generation !== this.generation) return;
				this.stepInFlight = false;
				const queued = this.queuedStep;
				this.queuedStep = null;
				if (queued && queued.generation === this.generation) {
					const nextProvider = this.provider;
					const nextConfiguration = this.configuration;
					if (nextProvider && nextConfiguration) {
						void this.startStep(
							queued.frame,
							nextProvider,
							nextConfiguration,
							queued.generation,
						).then(queued.resolve);
						return;
					}
				}
				queued?.resolve([]);
				this.pendingStep = null;
			});
		this.pendingStep = completion.then(() => undefined);
		return completion;
	}

	async settle(): Promise<void> {
		while (this.pendingStep) {
			const pending = this.pendingStep;
			await pending;
			if (this.pendingStep === pending) this.pendingStep = null;
		}
	}

	/** Waits for configuration, target sync, and active inference before disposal. */
	async disposeSettled(): Promise<void> {
		if (this.disposal) return this.disposal;
		this.disposed = true;
		this.configurationRevision += 1;
		const disposal = (async () => {
			await this.configurationQueue;
			await this.resetProviderSettled();
			this.configuration = null;
		})();
		this.disposal = disposal;
		return disposal;
	}

	private async resetProviderSettled(): Promise<void> {
		const provider = this.provider;
		const pendingStep = this.pendingStep;
		const pendingTargetSync = this.targetSyncQueue;
		this.generation += 1;
		this.targetSyncEpoch += 1;
		this.targetConfigurationEpoch += 1;
		this.targetConfigurationPending = 0;
		this.targetSyncQueue = Promise.resolve();
		this.targetSyncPending = 0;
		this.clearQueuedStep();
		this.provider = null;
		this.targets.clear();
		this.lastSubmittedFrame = -1;
		await Promise.all([pendingStep, pendingTargetSync]);
		provider?.dispose();
		if (this.pendingStep === pendingStep) this.pendingStep = null;
		this.stepInFlight = false;
	}
	private queueProviderInitialization(
		provider: TrackerProvider,
		initialize: () => Promise<void>,
	): Promise<void> {
		const previous = this.providerInitQueues.get(provider) ?? Promise.resolve();
		const operation = previous.catch(() => undefined).then(initialize);
		this.providerInitQueues.set(provider, operation);
		return operation.finally(() => {
			if (this.providerInitQueues.get(provider) === operation) {
				this.providerInitQueues.delete(provider);
			}
		});
	}

	private queueTargetSync(
		targets: readonly TrackerSeed[],
		revision: number,
		provider: TrackerProvider,
	): Promise<void> {
		const syncEpoch = this.targetSyncEpoch;
		this.targetSyncPending += 1;
		const operation = this.targetSyncQueue.then(async () => {
			if (
				revision !== this.configurationRevision ||
				provider !== this.provider
			) {
				return;
			}
			await this.syncTargets(provider, targets, revision, syncEpoch);
		});
		const tracked = operation.finally(() => {
			if (syncEpoch === this.targetSyncEpoch) this.targetSyncPending -= 1;
		});
		this.targetSyncQueue = tracked.catch(() => undefined);
		return tracked;
	}

	private async syncTargets(
		provider: TrackerProvider,
		targets: readonly TrackerSeed[],
		revision: number,
		syncEpoch: number,
	): Promise<void> {
		if (
			provider !== this.provider ||
			revision !== this.configurationRevision ||
			syncEpoch !== this.targetSyncEpoch
		)
			return;
		const next = new Map(targets.map((target) => [target.targetId, target]));
		for (const targetId of this.targets.keys()) {
			if (!next.has(targetId)) {
				provider.removeTarget(targetId);
				this.targets.delete(targetId);
			}
		}
		for (const target of targets) {
			const previous = this.targets.get(target.targetId);
			if (previous) {
				if (JSON.stringify(previous) === JSON.stringify(target)) continue;
				provider.removeTarget(target.targetId);
				this.targets.delete(target.targetId);
			}
			if (!this.targets.has(target.targetId)) {
				await provider.addTarget(target);
				if (
					provider !== this.provider ||
					revision !== this.configurationRevision ||
					syncEpoch !== this.targetSyncEpoch
				)
					return;
				this.targets.set(target.targetId, target);
			}
		}
	}

	private clearQueuedStep(): void {
		this.queuedStep?.resolve([]);
		this.queuedStep = null;
	}
}
