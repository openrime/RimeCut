import type { MediaAsset } from "@/lib/media/types";

/** Metadata produced after the asset card has already been persisted. */
export type MediaAssetBackgroundPatch = Partial<
	Omit<MediaAsset, "id" | "source" | "url">
>;

export interface MediaAssetBackgroundStageContext {
	signal: AbortSignal;
	targetAssetId: string;
	asset: MediaAsset;
	getCurrentAsset?: () => MediaAsset | undefined;
}

export interface MediaAssetBackgroundStage {
	id: string;
	/** Stage requires a bound Headless Session (for example, a worker-backed poster). */
	requiresHeadlessSession?: boolean;
	/** Sample the asset after a registered telemetry stage has committed its patch. */
	afterTelemetry?: boolean;
	run(
		context: MediaAssetBackgroundStageContext,
	): Promise<MediaAssetBackgroundPatch | null>;
}

export interface MediaAssetBackgroundTask {
	stages: readonly MediaAssetBackgroundStage[];
	cancel?(): Promise<void> | void;
}

const registeredTasks = new WeakMap<
	MediaAsset,
	Set<MediaAssetBackgroundTask>
>();

export function registerMediaAssetBackgroundTask({
	asset,
	task,
}: {
	asset: MediaAsset;
	task: MediaAssetBackgroundTask;
}): () => void {
	const tasks =
		registeredTasks.get(asset) ?? new Set<MediaAssetBackgroundTask>();
	tasks.add(task);
	registeredTasks.set(asset, tasks);
	return () => {
		if (registeredTasks.get(asset) !== tasks || !tasks.delete(task)) return;
		if (tasks.size === 0) registeredTasks.delete(asset);
		cancelTask(task);
	};
}

export function hasMediaAssetBackgroundTask({
	asset,
}: {
	asset: MediaAsset;
}): boolean {
	return registeredTasks.has(asset);
}

export function takeMediaAssetBackgroundTask({
	asset,
}: {
	asset: MediaAsset;
}): MediaAssetBackgroundTask | null {
	const tasks = registeredTasks.get(asset);
	if (!tasks) return null;
	registeredTasks.delete(asset);
	return {
		stages: [...tasks].flatMap((task) => task.stages),
		cancel: async () => {
			await Promise.all([...tasks].map(async (task) => await task.cancel?.()));
		},
	};
}

export function discardMediaAssetBackgroundTask({
	asset,
}: {
	asset: MediaAsset;
}): void {
	const task = takeMediaAssetBackgroundTask({ asset });
	if (!task) return;
	cancelTask(task);
}

function cancelTask(task: MediaAssetBackgroundTask): void {
	void Promise.resolve()
		.then(() => task.cancel?.())
		.catch((error) =>
			console.warn("[media-import] background cancellation failed", error),
		);
}

interface ActiveTask {
	token: symbol;
	controller: AbortController;
	task: MediaAssetBackgroundTask;
	done: Promise<void>;
}

/** Runs independent stages concurrently, but commits their patches in stage completion order. */
export class MediaAssetBackgroundTaskController {
	private readonly active = new Map<string, ActiveTask>();

	start({
		sourceAsset,
		targetAssetId,
		applyPatch,
		waitForStage,
		getCurrentAsset,
		onStageError = ({ stageId, error }) =>
			console.warn(`[media-import] phase=${stageId} failed`, error),
	}: {
		sourceAsset: MediaAsset;
		targetAssetId: string;
		applyPatch: (input: {
			stageId: string;
			patch: MediaAssetBackgroundPatch;
			signal: AbortSignal;
		}) => Promise<void>;
		waitForStage?: (input: {
			stage: MediaAssetBackgroundStage;
			signal: AbortSignal;
		}) => Promise<void> | void;
		getCurrentAsset?: () => MediaAsset | undefined;
		onStageError?: (input: { stageId: string; error: unknown }) => void;
	}): Promise<void> | null {
		const task = takeMediaAssetBackgroundTask({ asset: sourceAsset });
		if (!task) return null;
		this.cancel({ targetAssetId });

		const token = Symbol(targetAssetId);
		const controller = new AbortController();
		const active: ActiveTask = {
			token,
			controller,
			task,
			done: Promise.resolve(),
		};
		this.active.set(targetAssetId, active);
		let commitTail = Promise.resolve();
		let asset = sourceAsset;
		const isCurrent = () =>
			!controller.signal.aborted &&
			this.active.get(targetAssetId)?.token === token;

		const runStage = async (stage: MediaAssetBackgroundStage) => {
			try {
				const readiness = waitForStage?.({ stage, signal: controller.signal });
				if (readiness) await readiness;
				if (!isCurrent()) return;
				const patch = await stage.run({
					signal: controller.signal,
					targetAssetId,
					asset,
					getCurrentAsset,
				});
				if (!patch || !isCurrent()) return;
				const metadata = sanitizePatch(patch);
				const commit = commitTail.then(async () => {
					if (!isCurrent()) return;
					await applyPatch({
						stageId: stage.id,
						patch: metadata,
						signal: controller.signal,
					});
					asset = { ...asset, ...metadata };
				});
				commitTail = commit.catch(() => undefined);
				await commit;
			} catch (error) {
				if (!controller.signal.aborted)
					onStageError({ stageId: stage.id, error });
			}
		};

		const telemetry = task.stages.find((stage) => stage.id === "telemetry");
		const telemetryDone = telemetry ? runStage(telemetry) : undefined;
		active.done = Promise.all([
			telemetryDone,
			...task.stages
				.filter((stage) => stage !== telemetry)
				.map((stage) =>
					stage.afterTelemetry && telemetryDone
						? telemetryDone.then(() => runStage(stage))
						: runStage(stage),
				),
		])
			.then(async () => await commitTail)
			.finally(() => {
				if (this.active.get(targetAssetId)?.token === token)
					this.active.delete(targetAssetId);
			});
		return active.done;
	}

	cancel({ targetAssetId }: { targetAssetId: string }): void {
		const active = this.active.get(targetAssetId);
		if (!active) return;
		this.active.delete(targetAssetId);
		active.controller.abort();
		cancelTask(active.task);
	}

	reconcile({ activeAssetIds }: { activeAssetIds: ReadonlySet<string> }): void {
		for (const id of this.active.keys()) {
			if (!activeAssetIds.has(id)) this.cancel({ targetAssetId: id });
		}
	}

	cancelAll(): void {
		for (const targetAssetId of [...this.active.keys()])
			this.cancel({ targetAssetId });
	}

	hasActiveTask({ targetAssetId }: { targetAssetId: string }): boolean {
		return this.active.has(targetAssetId);
	}
}

function sanitizePatch(
	patch: MediaAssetBackgroundPatch,
): MediaAssetBackgroundPatch {
	const {
		id: _id,
		source: _source,
		url: _url,
		...safePatch
	} = patch as MediaAssetBackgroundPatch &
		Partial<Pick<MediaAsset, "id" | "source" | "url">>;
	return safePatch;
}
