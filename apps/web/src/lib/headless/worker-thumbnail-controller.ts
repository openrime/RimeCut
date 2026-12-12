import type { AssetThumbnailPlan } from "@rimecut/api";
import type {
	ThumbnailWorkerEvent,
	ThumbnailWorkerRequest,
} from "@/services/thumbnail-cache/worker-protocol";
import {
	missingThumbnailIndices,
	sameThumbnailPlan,
} from "@/services/thumbnail-cache/worker-protocol";

const FRAMES_PER_COLD_TURN = 4;

interface ThumbnailJob {
	readonly sessionId: string;
	readonly mediaId: string;
	readonly controller: AbortController;
	readonly request: ThumbnailWorkerRequest;
	iterator: AsyncIterator<ThumbnailWorkerEvent> | null;
	closing: Promise<unknown> | null;
	plan: AssetThumbnailPlan | null;
	remaining: Set<number>;
	framesUntilYield: number;
	pending: Promise<IteratorResult<ThumbnailWorkerEvent>> | null;
}

interface PreviewState {
	pending: number;
	generation: number;
	active: boolean;
	awaiting: boolean;
	readonly surfaces: Set<string>;
	readonly controller: AbortController;
}

/** One cold decoder owner; preview waits never join the cold-work FIFO. */
export class WorkerThumbnailController {
	private readonly jobs = new Map<string, ThumbnailJob>();
	private readonly hostJobs = new Map<
		string,
		{
			sessionId: string;
			mediaId: string;
			controller: AbortController;
			done: Promise<void>;
			finish: () => void;
		}
	>();
	private readonly previews = new Map<string, PreviewState>();
	private readonly waiters = new Set<() => void>();
	private owner: string | null = null;
	private exporting = false;
	private sequence = 0;

	constructor(
		private readonly createStream: (
			sessionId: string,
			request: ThumbnailWorkerRequest,
			options: {
				signal: AbortSignal;
				namespace: string;
				waitForIdle: () => Promise<void>;
			},
		) => AsyncIterable<ThumbnailWorkerEvent>,
		private readonly yieldTurn = async () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, 0);
			await promise;
		},
	) {}

	openSession(sessionId: string): void {
		this.previews.set(sessionId, {
			pending: 0,
			generation: 0,
			active: false,
			awaiting: false,
			surfaces: new Set(),
			controller: new AbortController(),
		});
	}

	waitForHostIdle(
		sessionId: string,
		mediaId: string,
		hostId: string,
	): Promise<void> {
		const state = this.previews.get(sessionId);
		if (!state) return Promise.reject(new Error("thumbnail-session-disposed"));
		let job = this.hostJobs.get(hostId);
		if (!job) {
			const { promise, resolve } = Promise.withResolvers<void>();
			job = {
				sessionId,
				mediaId,
				controller: new AbortController(),
				done: promise,
				finish: resolve,
			};
			this.hostJobs.set(hostId, job);
		} else if (job.sessionId !== sessionId || job.mediaId !== mediaId) {
			return Promise.reject(
				new Error("Thumbnail host reservation belongs to another source"),
			);
		}
		return this.waitForIdle(
			hostId,
			AbortSignal.any([state.controller.signal, job.controller.signal]),
		);
	}

	releaseHostIdle(sessionId: string, hostId: string): void {
		const job = this.hostJobs.get(hostId);
		if (!job) return;
		if (job.sessionId !== sessionId)
			throw new Error("Thumbnail host reservation belongs to another session");
		this.hostJobs.delete(hostId);
		job.controller.abort(
			new DOMException("Thumbnail staging cancelled", "AbortError"),
		);
		if (this.owner === hostId) this.owner = null;
		job.finish();
		this.wake();
	}

	setSurface(sessionId: string, surfaceId: string, attached: boolean): void {
		const state = this.previews.get(sessionId);
		if (attached) state?.surfaces.add(surfaceId);
		else state?.surfaces.delete(surfaceId);
		this.wake();
	}

	expectPreview(sessionId: string, expected: boolean): void {
		const state = this.previews.get(sessionId);
		if (state) {
			state.generation++;
			state.awaiting = expected;
		}
		this.wake();
	}

	setPlayback(sessionId: string, active: boolean): void {
		const state = this.previews.get(sessionId);
		if (state) state.active = active;
		this.wake();
	}

	/** The returned generation prevents an obsolete preview from releasing newer work. */
	beginPreview(sessionId: string): number {
		const state = this.previews.get(sessionId);
		if (!state)
			throw new Error(`Thumbnail scheduler has no session ${sessionId}`);
		state.pending++;
		return state.generation;
	}

	finishPreview(sessionId: string, generation: number, settled: boolean): void {
		const state = this.previews.get(sessionId);
		if (!state) return;
		state.pending = Math.max(0, state.pending - 1);
		// A current render may settle while obsolete renders remain pending; their
		// pending count still blocks work, but must not erase this success later.
		if (state.generation === generation && settled) state.awaiting = false;
		this.wake();
	}

	setExporting(active: boolean): void {
		this.exporting = active;
		this.wake();
	}

	start(sessionId: string, request: ThumbnailWorkerRequest): string {
		if (!this.previews.has(sessionId))
			throw new Error("thumbnail-session-disposed");
		if (
			request.asset.type !== "video" ||
			!Number.isInteger(request.targetFrameCount) ||
			request.targetFrameCount < 1 ||
			request.targetFrameCount > 96 ||
			!Number.isInteger(request.frameHeight) ||
			request.frameHeight < 1 ||
			request.frameHeight > 256
		) {
			throw new Error("Invalid thumbnail source or dimensions");
		}
		const jobId = `${sessionId}:${++this.sequence}`;
		const controller = new AbortController();
		this.jobs.set(jobId, {
			sessionId,
			mediaId: request.asset.id,
			controller,
			request,
			iterator: null,
			closing: null,
			plan: null,
			remaining: new Set(),
			framesUntilYield: 1,
			pending: null,
		});
		return jobId;
	}

	async next(sessionId: string, jobId: string): Promise<ThumbnailWorkerEvent> {
		const job = this.requireJob(sessionId, jobId);
		if (job.pending) throw new Error("Thumbnail result is already in flight");
		const work = this.advance(jobId, job);
		job.pending = work;
		try {
			const result = await work;
			if (job.controller.signal.aborted) {
				if (!result.done && result.value.type === "frame")
					result.value.bitmap.close();
				throw job.controller.signal.reason;
			}
			if (result.done || result.value.type === "complete") {
				await this.closeIterator(job);
				this.release(jobId);
				return { type: "complete" };
			}
			return result.value;
		} catch (error) {
			job.controller.abort(error);
			this.wake();
			try {
				await this.closeIterator(job);
			} finally {
				this.release(jobId);
			}
			throw error;
		} finally {
			job.pending = null;
		}
	}

	private async advance(jobId: string, job: ThumbnailJob) {
		const { controller, plan, remaining } = job;
		await this.waitForIdle(jobId, controller.signal);
		if (!job.iterator) {
			const request = plan
				? { ...job.request, resume: { plan, missing: [...remaining] } }
				: job.request;
			job.closing = null;
			job.iterator = this.createStream(job.sessionId, request, {
				signal: controller.signal,
				namespace: `__thumbnail:${jobId}:`,
				waitForIdle: () => this.waitForIdle(jobId, controller.signal),
			})[Symbol.asyncIterator]();
			if (plan) {
				const next = await job.iterator.next();
				if (!next.done && next.value.type === "frame")
					next.value.bitmap.close();
				if (
					next.done ||
					next.value.type !== "plan" ||
					!sameThumbnailPlan(plan, next.value.plan)
				)
					throw new Error("Thumbnail sampling plan changed during resumption");
			}
		}
		const result = await job.iterator.next();
		if (result.done) return result;
		const event = result.value;
		if (event.type === "plan" && !plan) {
			job.plan = event.plan;
			job.remaining = new Set(
				missingThumbnailIndices(job.request, event.plan) ??
					Array.from({ length: event.plan.frameCount }, (_, index) => index),
			);
		} else if (event.type === "frame") {
			remaining.delete(event.frameIndex);
			job.framesUntilYield--;
			if (
				job.framesUntilYield <= 0 &&
				remaining.size > 0 &&
				this.waiters.size > 0
			) {
				// Release the decoder and GPU namespace before a different job enters.
				try {
					await this.closeIterator(job);
				} catch (error) {
					event.bitmap.close();
					throw error;
				}
				job.framesUntilYield = FRAMES_PER_COLD_TURN;
				this.yieldOwnership(jobId);
			}
		}
		return result;
	}

	private closeIterator(job: ThumbnailJob): Promise<unknown> {
		const iterator = job.iterator;
		if (iterator) {
			job.iterator = null;
			job.closing = Promise.resolve().then(() => iterator.return?.());
		}
		return job.closing ?? Promise.resolve();
	}

	async cancel(sessionId: string, jobId: string): Promise<void> {
		const job = this.jobs.get(jobId);
		if (!job) return;
		if (job.sessionId !== sessionId)
			throw new Error("Thumbnail job belongs to another session");
		job.controller.abort(new DOMException("Thumbnail cancelled", "AbortError"));
		this.wake();
		await job.pending?.catch(() => undefined);
		try {
			await this.closeIterator(job);
		} finally {
			this.release(jobId);
		}
	}

	async cancelStreams(sessionId: string, mediaId?: string): Promise<void> {
		await Promise.all(
			[...this.jobs]
				.filter(
					([, job]) =>
						job.sessionId === sessionId &&
						(mediaId === undefined || job.mediaId === mediaId),
				)
				.map(([jobId]) => this.cancel(sessionId, jobId)),
		);
	}

	async cancelMedia(sessionId: string, mediaId?: string): Promise<void> {
		const hostDrains: Promise<void>[] = [];
		for (const job of this.hostJobs.values()) {
			if (
				job.sessionId === sessionId &&
				(mediaId === undefined || job.mediaId === mediaId)
			) {
				job.controller.abort(
					new DOMException("Thumbnail staging cancelled", "AbortError"),
				);
				hostDrains.push(job.done);
			}
		}
		await Promise.all([...hostDrains, this.cancelStreams(sessionId, mediaId)]);
	}

	async disposeSession(sessionId: string): Promise<void> {
		this.previews
			.get(sessionId)
			?.controller.abort(
				new DOMException("Thumbnail session disposed", "AbortError"),
			);
		this.previews.delete(sessionId);
		await this.cancelMedia(sessionId);
		this.wake();
	}

	async dispose(): Promise<void> {
		await Promise.all(
			[...this.previews.keys()].map((id) => this.disposeSession(id)),
		);
	}

	private requireJob(sessionId: string, jobId: string): ThumbnailJob {
		const job = this.jobs.get(jobId);
		if (!job || job.sessionId !== sessionId)
			throw new Error("Thumbnail job is unavailable in this session");
		return job;
	}

	private canRun(jobId: string): boolean {
		if (this.exporting || (this.owner !== null && this.owner !== jobId))
			return false;
		for (const state of this.previews.values()) {
			if (
				state.pending > 0 ||
				(state.surfaces.size > 0 && (state.active || state.awaiting))
			)
				return false;
		}
		return true;
	}

	private async waitForIdle(jobId: string, signal: AbortSignal): Promise<void> {
		// A task boundary lets queued preview/control messages take priority.
		await this.yieldTurn();
		while (true) {
			signal.throwIfAborted();
			if (this.canRun(jobId)) {
				this.owner = jobId;
				return;
			}
			const { promise, resolve } = Promise.withResolvers<void>();
			const wake = () => {
				this.waiters.delete(wake);
				signal.removeEventListener("abort", wake);
				resolve();
			};
			this.waiters.add(wake);
			signal.addEventListener("abort", wake, { once: true });
			await promise;
		}
	}

	private release(jobId: string): void {
		this.jobs.delete(jobId);
		this.yieldOwnership(jobId);
	}

	private yieldOwnership(jobId: string): void {
		if (this.owner === jobId) this.owner = null;
		this.wake();
	}

	private wake(): void {
		for (const wake of [...this.waiters]) wake();
	}
}
