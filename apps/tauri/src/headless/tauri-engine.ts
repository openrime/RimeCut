import { projectCommittedProviderState } from "../../../web/src/lib/headless/provider-state";
import type {
	CapabilityDescriptor,
	EngineError,
	ExportJob,
	ExportJobRequest,
	ExportJobStatus,
	ExportProgressUpdate,
	ExportResult,
	HeadlessEngine,
	HeadlessSession,
	MediaHandle,
	MediaSourceDescriptor,
	ProjectCommand,
	ProjectCommandResult,
	ProjectDocument,
	RenderSurfaceDescriptor,
	SelectProviderRequest,
	SessionDescriptor,
	SessionEvent,
	SessionOpenOptions,
	SessionRenderRequest,
	SessionRenderResult,
	SessionSubscription,
	TimelineEditCommand,
	TimelineEditResult,
} from "@rimecut/api/headless";
import { HEADLESS_API_VERSION } from "@rimecut/api/headless";
import type {
	TauriExportAudioBridge,
	TauriExportAudioLease,
} from "./native-export-audio";
import type {
	TauriExportFrameBridge,
	TauriExportFrameLease,
} from "./native-export-frame";
import { nativeMediaSource } from "./native-media-source";

export type TauriInvoke = <T>(
	cmd: string,
	args?: Record<string, unknown>,
) => Promise<T>;

// Only document/patch-bearing commands use binary UTF-8 JSON. Control and
// render responses keep their existing transport and quota.
const STATE_RESPONSE_COMMANDS = new Set([
	"headless_snapshot",
	"headless_apply",
	"headless_select_provider",
	"headless_execute_edit",
	"headless_undo_edit",
	"headless_redo_edit",
	"headless_drain_events",
]);

export function decodeStateResponse<T>(cmd: string, result: unknown): T {
	if (!STATE_RESPONSE_COMMANDS.has(cmd)) return result as T;
	let bytes: ArrayBuffer | Uint8Array;
	if (result instanceof ArrayBuffer || result instanceof Uint8Array) {
		bytes = result;
	} else if (
		Array.isArray(result) &&
		result.length > 0 &&
		result.some((entry) => typeof entry === "number")
	) {
		// Tauri 2.11.5 postMessage fallback serializes Raw Vec<u8> as number[].
		// Validate before conversion: Uint8Array would silently truncate/wrap.
		for (const entry of result) {
			if (!Number.isInteger(entry) || entry < 0 || entry > 255)
				throw new TypeError("Invalid Headless state response byte array");
		}
		bytes = new Uint8Array(result);
	} else {
		// Preserve injected objects and event arrays, including ambiguous [].
		return result as T;
	}
	// Respect view offsets; reject corrupt UTF-8/JSON rather than hiding it.
	return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

function withStateResponses(invoke: TauriInvoke): TauriInvoke {
	return async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> =>
		decodeStateResponse<T>(cmd, await invoke<unknown>(cmd, args));
}

export type TauriEventUnlisten = () => Promise<void> | void;
export type TauriEventListen = <T = unknown>(
	event: string,
	handler: (payload: T) => void,
) => Promise<TauriEventUnlisten>;

export type TauriPublicExportFallback = (context: {
	readonly request: ExportJobRequest;
	readonly document: ProjectDocument;
	readonly mediaSources: readonly MediaSourceDescriptor[];
}) => ExportJob;

/**
 * Timer seam for the native export progress poll. Production uses the global
 * timers; tests drive the poll deterministically instead of sleeping.
 */
export interface TauriExportTimers {
	readonly schedule: (callback: () => void, delayMs: number) => unknown;
	readonly cancel: (handle: unknown) => void;
}

const defaultExportTimers: TauriExportTimers = {
	schedule: (callback, delayMs) => setTimeout(callback, delayMs),
	cancel: (handle) => clearTimeout(handle as number),
};

function isTerminalStatus(status: ExportJobStatus): boolean {
	return (
		status === "succeeded" || status === "cancelled" || status === "failed"
	);
}

export function normalizeExportError(error: unknown): EngineError {
	if (typeof error === "object" && error !== null) {
		const value = error as {
			code?: unknown;
			message?: unknown;
			detail?: unknown;
		};
		if (typeof value.code === "string" && typeof value.message === "string")
			return {
				code: value.code as EngineError["code"],
				message: value.message,
				detail: value.detail as EngineError["detail"],
			};
	}
	return {
		code: "export-failed",
		message: error instanceof Error ? error.message : String(error),
	};
}

function isPublicWebFallback(error: unknown): boolean {
	if (typeof error !== "object" || error === null || !("detail" in error))
		return false;
	const detail = error.detail;
	if (typeof detail !== "object" || detail === null || !("fallback" in detail))
		return false;
	return detail.fallback === "public-web";
}

const NATIVE_POOL_STAGE = Symbol("rimecut.nativePoolStage");

/**
 * A native pool export carries staged bytes that the relay must copy into
 * browser OPFS. A public-Web fallback has already written the pool file and
 * must not be staged a second time.
 */
export function hasNativePoolStage(result: ExportResult): boolean {
	return Reflect.get(result, NATIVE_POOL_STAGE) === true;
}

export interface TauriHeadlessEngineOptions {
	readonly invoke: TauriInvoke;
	readonly capabilities: readonly CapabilityDescriptor[];
	readonly listen?: TauriEventListen;
	readonly publicExportFallback?: TauriPublicExportFallback;
	readonly exportAudioBridge?: TauriExportAudioBridge;
	readonly exportFrameBridge?: TauriExportFrameBridge;
	readonly exportTimers?: TauriExportTimers;
	readonly capabilityFilter?: (
		capabilities: readonly CapabilityDescriptor[],
	) => readonly CapabilityDescriptor[];
}

/**
 * Production factory: capability discovery crosses Tauri IPC once, before
 * the synchronous HeadlessEngine.listCapabilities() surface is exposed.
 */
export async function createTauriHeadlessEngine(
	options: Omit<TauriHeadlessEngineOptions, "capabilities">,
): Promise<TauriHeadlessEngine> {
	const discovered = await options.invoke<CapabilityDescriptor[]>(
		"headless_list_capabilities",
	);
	const capabilities = options.capabilityFilter?.(discovered) ?? discovered;
	return new TauriHeadlessEngine({ ...options, capabilities });
}

export class TauriHeadlessEngine implements HeadlessEngine {
	readonly apiVersion = HEADLESS_API_VERSION;
	private readonly sessions = new Map<string, TauriHeadlessSession>();
	private readonly listen: TauriEventListen;
	private readonly capabilities: readonly CapabilityDescriptor[];

	constructor(private readonly options: TauriHeadlessEngineOptions) {
		this.listen = options.listen ?? defaultTauriListen();
		this.capabilities = options.capabilities.map((entry) => ({
			capability: entry.capability,
			providers: [...entry.providers],
		}));
	}

	async openSession(options: SessionOpenOptions): Promise<HeadlessSession> {
		const descriptor = await this.options.invoke<SessionDescriptor>(
			"headless_open_session",
			{
				...((options as SessionOpenOptions & { workerProviders?: unknown })
					.workerProviders === undefined
					? {}
					: {
							workerProviders: (
								options as SessionOpenOptions & { workerProviders?: unknown }
							).workerProviders,
						}),
				options: {
					document: options.document,
					userProviders: options.userProviders ?? {},
				},
			},
		);
		const session = new TauriHeadlessSession(
			descriptor,
			this.options.invoke,
			this.listen,
			() => this.sessions.delete(descriptor.sessionId),
			this.options.publicExportFallback,
			this.options.exportAudioBridge,
			this.options.exportFrameBridge,
			this.options.exportTimers ?? defaultExportTimers,
		);
		this.sessions.set(descriptor.sessionId, session);
		return session;
	}

	listSessions(): readonly SessionDescriptor[] {
		return Array.from(this.sessions.values(), (session) => session.describe());
	}

	listCapabilities(): readonly CapabilityDescriptor[] {
		return this.capabilities.map((entry) => ({
			capability: entry.capability,
			providers: [...entry.providers],
		}));
	}
}

class TauriHeadlessSession implements HeadlessSession {
	private descriptor: SessionDescriptor;
	private readonly invoke: TauriInvoke;
	private readonly mediaSources = new Map<string, MediaSourceDescriptor>();
	private disposed = false;
	private readonly listeners = new Set<(event: SessionEvent) => void>();
	private readonly activeExports = new Set<() => Promise<void>>();
	private listenerPromise: Promise<TauriEventUnlisten> | null = null;

	constructor(
		descriptor: SessionDescriptor,
		invoke: TauriInvoke,
		private readonly listen: TauriEventListen,
		private readonly onDispose: () => void,
		private readonly publicExportFallback:
			| TauriPublicExportFallback
			| undefined,
		private readonly exportAudioBridge: TauriExportAudioBridge | undefined,
		private readonly exportFrameBridge: TauriExportFrameBridge | undefined,
		private readonly exportTimers: TauriExportTimers,
	) {
		this.descriptor = descriptor;
		this.invoke = withStateResponses(invoke);
	}

	describe(): SessionDescriptor {
		return this.descriptor;
	}

	snapshot(): Promise<ProjectDocument> {
		this.assertLive();
		return this.invoke<ProjectDocument>("headless_snapshot", {
			sessionId: this.descriptor.sessionId,
		});
	}

	openMedia(source: MediaSourceDescriptor): Promise<MediaHandle> {
		this.assertLive();
		return this.invoke<MediaHandle>("headless_open_media", {
			sessionId: this.descriptor.sessionId,
			source: nativeMediaSource(source),
		}).then((handle) => {
			this.mediaSources.set(source.mediaId, structuredClone(source));
			return handle;
		});
	}

	async updateMediaMetadata(
		mediaId: string,
		metadata: Readonly<Record<string, unknown>>,
	): Promise<void> {
		this.assertLive();
		const source = this.mediaSources.get(mediaId);
		await this.invoke<void>("headless_update_media_metadata", {
			sessionId: this.descriptor.sessionId,
			mediaId,
			metadata,
		});
		if (source && this.mediaSources.get(mediaId) === source) {
			this.mediaSources.set(mediaId, {
				...source,
				telemetry: { ...source.telemetry, ...structuredClone(metadata) },
			});
		}
	}

	closeMedia(mediaId: string): Promise<void> {
		this.assertLive();
		return this.invoke<void>("headless_close_media", {
			sessionId: this.descriptor.sessionId,
			mediaId,
		}).then(() => {
			this.mediaSources.delete(mediaId);
		});
	}

	releaseFrame(frameId: string): Promise<void> {
		this.assertLive();
		return this.invoke<void>("headless_release_frame", {
			sessionId: this.descriptor.sessionId,
			frameId,
		});
	}

	async selectProvider(
		request: SelectProviderRequest,
	): Promise<ProjectCommandResult> {
		this.assertLive();
		const result = await this.invoke<ProjectCommandResult>(
			"headless_select_provider",
			{ sessionId: this.descriptor.sessionId, request },
		);
		this.updateDescriptor(result);
		if (result.status !== "failed" || result.error.detail?.committed === true)
			await this.refreshDescriptor();
		return result;
	}

	attachSurface(surface: RenderSurfaceDescriptor): Promise<void> {
		this.assertLive();
		return this.invoke<void>("headless_attach_surface", {
			sessionId: this.descriptor.sessionId,
			surface,
		});
	}

	detachSurface(surfaceId: string): Promise<void> {
		this.assertLive();
		return this.invoke<void>("headless_detach_surface", {
			sessionId: this.descriptor.sessionId,
			surfaceId,
		});
	}

	async executeEdit(command: TimelineEditCommand): Promise<TimelineEditResult> {
		this.assertLive();
		await this.listenerPromise;
		const result = await this.invoke<TimelineEditResult>(
			"headless_execute_edit",
			{
				sessionId: this.descriptor.sessionId,
				command,
			},
		);
		this.updateEditDescriptor(result);
		return result;
	}

	async undoEdit(): Promise<TimelineEditResult> {
		this.assertLive();
		await this.listenerPromise;
		const result = await this.invoke<TimelineEditResult>("headless_undo_edit", {
			sessionId: this.descriptor.sessionId,
		});
		this.updateEditDescriptor(result);
		return result;
	}

	async redoEdit(): Promise<TimelineEditResult> {
		this.assertLive();
		await this.listenerPromise;
		const result = await this.invoke<TimelineEditResult>("headless_redo_edit", {
			sessionId: this.descriptor.sessionId,
		});
		this.updateEditDescriptor(result);
		return result;
	}

	beginEditGroup(label: string): Promise<void> {
		this.assertLive();
		return this.invoke<void>("headless_begin_edit_group", {
			sessionId: this.descriptor.sessionId,
			label,
		});
	}

	endEditGroup(): Promise<void> {
		this.assertLive();
		return this.invoke<void>("headless_end_edit_group", {
			sessionId: this.descriptor.sessionId,
		});
	}

	private updateEditDescriptor(result: TimelineEditResult): void {
		if (
			result.status !== "applied" ||
			result.nextRevision.counter < this.descriptor.revision.counter
		)
			return;
		// Edits never change the provider set; the descriptor mirrors live
		// identities, so authored document pins must not overwrite them.
		this.descriptor = {
			...this.descriptor,
			revision: result.nextRevision,
		};
	}
	async apply(command: ProjectCommand): Promise<ProjectCommandResult> {
		this.assertLive();
		await this.listenerPromise;
		const result = await this.invoke<ProjectCommandResult>("headless_apply", {
			sessionId: this.descriptor.sessionId,
			command,
		});
		this.updateDescriptor(result);
		if (
			(result.status !== "failed" || result.error.detail?.committed === true) &&
			(command.kind === "project.set-provider" ||
				command.kind === "project.set-providers" ||
				command.kind === "project.clear-provider")
		) {
			await this.refreshDescriptor();
		}
		return result;
	}

	render(request: SessionRenderRequest): Promise<SessionRenderResult> {
		this.assertLive();
		return this.invoke<SessionRenderResult>("headless_render", { request });
	}
	export(request: ExportJobRequest): ExportJob {
		this.assertLive();
		const invoke = this.invoke;
		const sessionId = this.descriptor.sessionId;
		let status: ExportJobStatus = "queued";
		let latest: ExportProgressUpdate = {
			jobId: request.jobId,
			status,
			completedMicroseconds: 0,
			totalMicroseconds: Math.max(
				0,
				request.endMicroseconds - request.startMicroseconds,
			),
		};
		let resultPromise: Promise<ExportResult> | null = null;
		let pollTimer: unknown;
		let stopped = false;
		let cancelRequested = request.signal?.aborted ?? false;
		let nativeStarted = false;
		let fallbackJob: ExportJob | null = null;
		const listeners = new Set<(update: ExportProgressUpdate) => void>();
		const wantsHostAudio =
			request.encoderConfig?.includeAudio === true &&
			this.exportAudioBridge !== undefined &&
			(this.exportAudioBridge.shouldBind?.(request) ?? true);
		const wantsHostFrame =
			this.exportFrameBridge !== undefined &&
			(this.exportFrameBridge.shouldBind?.(request) ?? true);
		const wantsGenericNativeResolution =
			request.encoderConfig?.backend === "native" &&
			this.exportFrameBridge?.resolveBackend !== undefined;
		// Bind the document and source descriptors at invocation. A fallback
		// started later must never substitute a newer revision or source set.
		const capturedDocument =
			this.publicExportFallback ||
			wantsHostAudio ||
			wantsHostFrame ||
			wantsGenericNativeResolution
				? invoke<ProjectDocument>("headless_snapshot", { sessionId })
				: null;
		if (capturedDocument) void capturedDocument.catch(() => undefined);
		const mediaSources = [...this.mediaSources.values()].map((source) =>
			structuredClone(source),
		);
		let audioLease: TauriExportAudioLease | null = null;
		let frameLease: TauriExportFrameLease | null = null;
		const releaseExportLeases = async (): Promise<void> => {
			const ownedAudio = audioLease;
			const ownedFrame = frameLease;
			audioLease = null;
			frameLease = null;
			await Promise.allSettled([
				ownedAudio ? ownedAudio.dispose() : Promise.resolve(),
				ownedFrame ? ownedFrame.dispose() : Promise.resolve(),
			]);
		};
		const stop = (): void => {
			stopped = true;
			this.exportTimers.cancel(pollTimer);
			request.signal?.removeEventListener("abort", requestCancel);
			listeners.clear();
			this.activeExports.delete(disposeExport);
		};
		const notify = (update: ExportProgressUpdate): void => {
			if (update.jobId !== request.jobId) return;
			latest = { ...update, jobId: request.jobId };
			status = latest.status;
			for (const listener of [...listeners]) listener(latest);
			if (isTerminalStatus(status)) stop();
		};
		const publishFailure = (error: unknown): ExportResult => {
			const normalized: ExportResult = {
				jobId: request.jobId,
				status: "failed",
				error: normalizeExportError(error),
			};
			notify({ ...latest, status: "failed", error: normalized.error });
			return normalized;
		};
		const poll = async (): Promise<void> => {
			if (stopped || isTerminalStatus(status)) return;
			try {
				const update = await invoke<ExportProgressUpdate>(
					"headless_export_progress",
					{
						jobId: request.jobId,
					},
				);
				// A native failure may still select the public fallback. Only the
				// result decides the wrapper's terminal status and releases listeners.
				if (stopped || isTerminalStatus(update.status)) return;
				notify(update);
			} catch {
				// Start/result errors are authoritative; a transient poll retries.
			}
			if (!stopped && !isTerminalStatus(status))
				pollTimer = this.exportTimers.schedule(() => void poll(), 100);
		};
		const runPublicFallback = async (): Promise<ExportResult> => {
			nativeStarted = false;
			stopped = true;
			this.exportTimers.cancel(pollTimer);
			const fallback = this.publicExportFallback;
			if (!fallback || !capturedDocument)
				return publishFailure(
					new Error("Public Web export fallback is not configured"),
				);
			let document: ProjectDocument;
			try {
				document = await capturedDocument;
			} catch (error) {
				return publishFailure(error);
			}
			const capturedRevision = document.revision.counter;
			const requestedRevision = request.documentRevision;
			// The caller's document revision is immutable across the fallback.
			// Exporting the invocation snapshot would silently change the edit
			// that the native path bound, so a mismatch is a hard failure.
			if (
				requestedRevision !== undefined &&
				requestedRevision !== capturedRevision
			)
				return publishFailure({
					code: "export-failed",
					message: `export document revision ${requestedRevision} does not match captured revision ${capturedRevision}`,
					detail: {
						jobId: request.jobId,
						requestedRevision,
						capturedRevision,
					},
				});
			let job: ExportJob;
			try {
				job = fallback({
					request: {
						...request,
						documentRevision: requestedRevision ?? capturedRevision,
					},
					document,
					mediaSources,
				});
			} catch (error) {
				return publishFailure(error);
			}
			fallbackJob = job;
			if (cancelRequested) await job.cancel();
			const subscription = job.progress(notify);
			try {
				const result = await job.result();
				const normalized: ExportResult = {
					...result,
					jobId: request.jobId,
					output: result.output
						? { ...result.output, destination: request.destination }
						: undefined,
				};
				notify({
					...latest,
					status: normalized.status,
					completedMicroseconds:
						normalized.status === "succeeded"
							? latest.totalMicroseconds
							: latest.completedMicroseconds,
					error: normalized.error,
				});
				return normalized;
			} catch (error) {
				return publishFailure(error);
			} finally {
				subscription.unsubscribe();
			}
		};
		const start = (): Promise<ExportResult> => {
			if (resultPromise) return resultPromise;
			resultPromise = (async () => {
				try {
					let resolvedNativeBackendId: string | undefined;
					if (
						(wantsHostAudio ||
							wantsHostFrame ||
							wantsGenericNativeResolution) &&
						capturedDocument
					) {
						const doc = await capturedDocument;
						if (wantsHostFrame && this.exportFrameBridge) {
							frameLease = await this.exportFrameBridge.open({
								sessionId,
								jobId: request.jobId,
								sceneId: request.sceneId,
								backend: request.encoderConfig?.backend,
								document: doc,
								mediaSources,
							});
							resolvedNativeBackendId = frameLease.resolvedBackendId;
						} else if (wantsGenericNativeResolution) {
							resolvedNativeBackendId =
								this.exportFrameBridge?.resolveBackend?.({
									backend: request.encoderConfig?.backend,
									document: doc,
								});
						}
						if (wantsHostAudio && this.exportAudioBridge) {
							const sampleRate =
								typeof request.encoderConfig?.audioSampleRate === "number"
									? request.encoderConfig.audioSampleRate
									: doc.timeline.sampleRate;
							audioLease = await this.exportAudioBridge.open({
								sessionId,
								jobId: request.jobId,
								sceneId: request.sceneId,
								sampleRate,
								document: doc,
								mediaSources,
							});
						}
					}
					const startRequest =
						request.encoderConfig?.backend === "native" &&
						resolvedNativeBackendId &&
						resolvedNativeBackendId !== "web" &&
						resolvedNativeBackendId !== "native"
							? {
									...request,
									encoderConfig: {
										...request.encoderConfig,
										backend: resolvedNativeBackendId,
									},
								}
							: request;
					const startArgs: Record<string, unknown> = {
						sessionId,
						request: startRequest,
					};
					if (audioLease) startArgs.hostAudioChannels = audioLease.channels;
					if (frameLease) startArgs.hostFrameBridge = true;
					status = await invoke<ExportJobStatus>(
						"headless_export_start",
						startArgs,
					);
					nativeStarted = true;
					if (cancelRequested)
						await invoke<void>("headless_export_cancel", {
							jobId: request.jobId,
						});
					void poll();
					const result = await invoke<ExportResult>("headless_export_result", {
						jobId: request.jobId,
					});
					if (result.status === "failed" && isPublicWebFallback(result.error)) {
						await releaseExportLeases();
						return await runPublicFallback();
					}
					notify({
						...latest,
						status: result.status,
						completedMicroseconds:
							result.status === "succeeded"
								? latest.totalMicroseconds
								: latest.completedMicroseconds,
						error: result.error,
					});
					const nativeResult: ExportResult = {
						...result,
						jobId: request.jobId,
					};
					if (
						result.status === "succeeded" &&
						result.output?.destination.kind === "pool"
					)
						Object.defineProperty(nativeResult, NATIVE_POOL_STAGE, {
							value: true,
							enumerable: true,
						});
					return nativeResult;
				} catch (error) {
					await releaseExportLeases();
					if (isPublicWebFallback(error) && this.publicExportFallback)
						return await runPublicFallback();
					publishFailure(error);
					throw error;
				} finally {
					await releaseExportLeases();
					stop();
				}
			})();
			return resultPromise;
		};
		const requestCancel = (): void => {
			cancelRequested = true;
			if (fallbackJob) void fallbackJob.cancel().catch(() => undefined);
			else if (nativeStarted)
				void invoke<void>("headless_export_cancel", {
					jobId: request.jobId,
				}).catch(() => undefined);
		};
		request.signal?.addEventListener("abort", requestCancel, { once: true });
		const disposeExport = async (): Promise<void> => {
			cancelRequested = true;
			if (fallbackJob) await fallbackJob.cancel().catch(() => undefined);
			else if (nativeStarted)
				await invoke<void>("headless_export_cancel", {
					jobId: request.jobId,
				}).catch(() => undefined);
			await resultPromise?.catch(() => undefined);
			stop();
		};
		this.activeExports.add(disposeExport);
		return {
			jobId: request.jobId,
			get status() {
				return status;
			},
			async cancel() {
				cancelRequested = true;
				if (resultPromise && isTerminalStatus(status)) {
					await resultPromise.catch(() => undefined);
					return;
				}
				const result = start();
				if (fallbackJob) await fallbackJob.cancel();
				else if (nativeStarted)
					await invoke<void>("headless_export_cancel", {
						jobId: request.jobId,
					});
				await result;
			},
			progress(listener) {
				listener(latest);
				if (!isTerminalStatus(status)) listeners.add(listener);
				return { unsubscribe: () => listeners.delete(listener) };
			},
			result: start,
		};
	}
	subscribe(listener: (event: SessionEvent) => void): SessionSubscription {
		this.assertLive();
		this.listeners.add(listener);
		this.ensureListening();
		return {
			unsubscribe: () => {
				this.listeners.delete(listener);
				if (this.listeners.size === 0) void this.stopListening();
			},
		};
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		await Promise.allSettled(
			[...this.activeExports].map((disposeExport) => disposeExport()),
		);
		try {
			await this.stopListening();
		} finally {
			try {
				await this.invoke<void>("headless_dispose", {
					sessionId: this.descriptor.sessionId,
				});
			} finally {
				this.mediaSources.clear();
				this.listeners.clear();
				this.onDispose();
			}
		}
	}

	private ensureListening(): void {
		if (this.listenerPromise) return;
		const eventName = `rimecut:headless:session:${this.descriptor.sessionId}`;
		this.listenerPromise = this.listen<{
			sessionId: string;
			event: SessionEvent;
		}>(eventName, (payload) => {
			if (payload.event.type === "project-patched") {
				if (payload.event.revision.counter < this.descriptor.revision.counter)
					return;
				this.descriptor = {
					...this.descriptor,
					revision: payload.event.revision,
					...projectCommittedProviderState(
						this.descriptor,
						payload.event.patch,
					),
				};
			} else if (payload.event.type === "state-changed") {
				this.descriptor = { ...this.descriptor, state: payload.event.next };
			}
			for (const listener of this.listeners) listener(payload.event);
		});
	}

	private async stopListening(): Promise<void> {
		if (!this.listenerPromise) return;
		const unlisten = await this.listenerPromise;
		this.listenerPromise = null;
		await unlisten();
	}

	private updateDescriptor(result: ProjectCommandResult): void {
		if (
			result.status !== "applied" ||
			result.nextRevision.counter < this.descriptor.revision.counter
		)
			return;
		// `providers` mirrors live lease identities, not authored pins; a
		// fallback makes `result.document.providers` differ from what ran.
		this.descriptor = {
			...this.descriptor,
			revision: result.nextRevision,
		};
	}

	/** Refresh actual lease identities; never silently keep stale execution state. */
	private async refreshDescriptor(): Promise<void> {
		try {
			this.descriptor = await this.invoke<SessionDescriptor>(
				"headless_describe",
				{ sessionId: this.descriptor.sessionId },
			);
		} catch (cause) {
			throw new Error(
				"Provider selection committed, but live descriptor refresh failed",
				{ cause },
			);
		}
	}

	private assertLive(): void {
		if (this.disposed) {
			throw {
				code: "session-disposed",
				message: "TauriHeadlessSession already disposed",
				detail: { sessionId: this.descriptor.sessionId },
			};
		}
	}
}

function defaultTauriListen(): TauriEventListen {
	return async (event, handler) => {
		const mod = await import("@tauri-apps/api/event");
		const off = await mod.listen(event, (raw) => handler(raw.payload as never));
		return async () => {
			off();
		};
	};
}
