import { projectCommittedProviderState } from "../../../web/src/lib/headless/provider-state";
import {
	bindActiveProviderLeases,
	unbindActiveProviderLeases,
} from "@rimecut/api/headless/host";
import type { createWorkerProviderHost } from "./worker-provider-host";
import type { WorkerProviderMessage } from "./worker-provider-protocol";
import { HEADLESS_API_VERSION } from "@rimecut/api/headless";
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

type RelayRequest = {
	readonly id: number;
	readonly method: string;
	readonly payload?: unknown;
};
type RelayResponse = {
	readonly id: number;
	readonly ok: boolean;
	readonly value?: unknown;
	readonly error?: unknown;
};
type RelayEvent = {
	readonly kind: "event";
	readonly sessionId: string;
	readonly event: SessionEvent;
};
type RelayExportProgress = {
	readonly kind: "export-progress";
	readonly jobId: string;
	readonly update: ExportProgressUpdate;
};
type RelayMessage =
	| RelayResponse
	| RelayEvent
	| RelayExportProgress
	| WorkerProviderMessage;
interface RelayPort
	extends Pick<
		MessagePort,
		"postMessage" | "addEventListener" | "start" | "close"
	> {}
type Pending = {
	readonly resolve: (value: unknown) => void;
	readonly reject: (error: unknown) => void;
};
type RelayCall = <T>(
	method: string,
	payload?: unknown,
	transfer?: Transferable[],
) => Promise<T>;
type ExportStart = {
	readonly jobId: string;
	readonly status: ExportJobStatus;
};
/** Bitmap handoff from the Worker scene evaluator to the native GPU store. */
export interface PortableTextureRelayUpload {
	/** Session id that owns the upload; drives disposal on the host. */
	readonly scope: string;
	readonly textureId: string;
	readonly width: number;
	readonly height: number;
	readonly rgba: Uint8Array;
}
export interface TauriRelayEngine extends HeadlessEngine {
	close(): void;
	/** Uploads RGBA bytes without serializing them into the render payload. */
	uploadPortableTexture(request: PortableTextureRelayUpload): Promise<void>;
	/** Releases a texture created for a frame that failed before rendering. */
	releasePortableTexture(textureId: string): Promise<void>;
}

export function createTauriRelayEngine(
	port: RelayPort,
	capabilities: readonly CapabilityDescriptor[] = [],
	options: {
		readonly providerHost?: ReturnType<typeof createWorkerProviderHost>;
	} = {},
): TauriRelayEngine {
	// This engine represents the native session plus its Worker lease bridge,
	// not the native process alone. Advertise only actual configured factories;
	// open still lets the native catalog validate descriptors and compatibility.
	const available = new Map<string, Set<string>>();
	for (const entry of capabilities)
		available.set(entry.capability, new Set(entry.providers));
	for (const descriptor of options.providerHost?.descriptors ?? []) {
		const providers = available.get(descriptor.capability) ?? new Set<string>();
		providers.add(descriptor.providerId);
		available.set(descriptor.capability, providers);
	}
	const bridgedCapabilities = [...available].map(([capability, providers]) => ({
		capability,
		providers: [...providers],
	}));
	let nextId = 1;
	let closed = false;
	let opening = 0;
	const pending = new Map<number, Pending>();
	const sessions = new Map<string, RelaySession>();
	const jobs = new Map<string, RelayExportJob>();
	const removeJob = (jobId: string, job: RelayExportJob): void => {
		if (jobs.get(jobId) === job) jobs.delete(jobId);
	};
	port.addEventListener("message", (event: MessageEvent<RelayMessage>) => {
		const message = event.data;
		if ("kind" in message && message.kind === "worker-provider-dispose") {
			void Promise.resolve()
				.then(() => options.providerHost?.disposeSession(message.sessionId))
				.then(
					() =>
						call<void>("workerProviderDisposed", {
							sessionId: message.sessionId,
							requestId: message.requestId,
						}),
					(error) =>
						call<void>("workerProviderDisposed", {
							sessionId: message.sessionId,
							requestId: message.requestId,
							error: {
								code: "host-transport-error",
								message: error instanceof Error ? error.message : String(error),
							},
						}),
				)
				.catch(() => undefined);
			return;
		}
		if ("kind" in message && message.kind === "worker-provider") {
			if (!options.providerHost) {
				void call<void>("workerProviderComplete", {
					sessionId: message.request.sessionId,
					requestId: message.request.requestId,
					error: {
						code: "host-transport-error",
						message: "Worker provider host is unavailable",
					},
				}).catch(() => undefined);
				return;
			}
			if (options.providerHost)
				void options.providerHost
					.handle(message.request, opening > 0)
					.then((completion) =>
						call<void>("workerProviderComplete", completion),
					)
					.catch(() => undefined);
			return;
		}
		if ("kind" in message) {
			if (message.kind === "export-progress") {
				jobs.get(message.jobId)?.receive(message.update);
				return;
			}
			sessions.get(message.sessionId)?.emit(message.event);
			return;
		}
		const entry = pending.get(message.id);
		if (!entry) return;
		pending.delete(message.id);
		if (message.ok) entry.resolve(message.value);
		else entry.reject(message.error);
	});
	port.start();
	const close = (): void => {
		if (closed) return;
		closed = true;
		const error = { code: "host-disposed", message: "Tauri relay is closed" };
		for (const entry of pending.values()) entry.reject(error);
		pending.clear();
		for (const job of jobs.values()) job.disposeLocal();
		jobs.clear();
		for (const session of sessions.values()) {
			session.markDisposed();
			unbindActiveProviderLeases(session);
		}
		void options.providerHost?.close().catch(() => undefined);
		sessions.clear();
		port.close();
	};
	const call: RelayCall = <T>(
		method: string,
		payload?: unknown,
		transfer?: Transferable[],
	): Promise<T> => {
		if (closed)
			return Promise.reject({
				code: "host-disposed",
				message: "Tauri relay is closed",
			});
		const id = nextId++;
		return new Promise<T>((resolve, reject) => {
			pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
			try {
				port.postMessage({ id, method, payload } satisfies RelayRequest, {
					transfer,
				});
			} catch (error) {
				pending.delete(id);
				reject(error);
			}
		});
	};
	const createExport = (
		sessionId: string,
		request: ExportJobRequest,
	): ExportJob => {
		if (closed)
			throw { code: "host-disposed", message: "Tauri relay is closed" };
		if (
			!request ||
			typeof request !== "object" ||
			typeof request.jobId !== "string" ||
			request.jobId.length === 0
		)
			throw {
				code: "host-message-invalid",
				message: "export request jobId is required",
			};
		if (jobs.has(request.jobId))
			throw {
				code: "export-failed",
				message: `export job already active: ${request.jobId}`,
				detail: { jobId: request.jobId },
			};
		let job: RelayExportJob;
		const remove = (): void => removeJob(request.jobId, job);
		job = new RelayExportJob(request.jobId, sessionId, request, call, remove);
		jobs.set(request.jobId, job);
		job.start();
		return job;
	};
	return {
		apiVersion: HEADLESS_API_VERSION,
		listCapabilities: () => bridgedCapabilities,
		listSessions: () =>
			[...sessions.values()].map((session) => session.describe()),
		openSession: async (openOptions: SessionOpenOptions) => {
			opening++;
			let descriptor: SessionDescriptor;
			try {
				descriptor = await call<SessionDescriptor>("openSession", {
					...openOptions,
					...(options.providerHost
						? {
								workerProviders: {
									descriptors: options.providerHost.descriptors,
								},
							}
						: {}),
				});
			} finally {
				opening--;
			}
			const session = new RelaySession(
				descriptor,
				call,
				async () => {
					try {
						await options.providerHost?.disposeSession(descriptor.sessionId);
					} finally {
						unbindActiveProviderLeases(session);
						sessions.delete(descriptor.sessionId);
					}
				},
				(sessionId, request) => createExport(sessionId, request),
				(sessionId) => {
					for (const job of [...jobs.values()]) {
						if (job.sessionId === sessionId) job.disposeLocal();
					}
				},
			);
			sessions.set(descriptor.sessionId, session);
			if (options.providerHost) {
				try {
					const bindings = options.providerHost.openSession(
						descriptor.sessionId,
					);
					bindActiveProviderLeases(session, bindings);
				} catch (error) {
					try {
						await session.dispose();
					} catch (cleanupError) {
						throw new AggregateError(
							[error, cleanupError],
							"Worker provider registration and session cleanup failed",
						);
					}
					throw error;
				}
			}
			return session;
		},
		uploadPortableTexture: (request) => {
			const { rgba } = request;
			const buffer = rgba.buffer;
			// Hand the pixels to the main thread without a structured-clone
			// copy when the view owns its whole buffer (the normal case).
			const transfer =
				buffer instanceof ArrayBuffer &&
				rgba.byteOffset === 0 &&
				rgba.byteLength === buffer.byteLength
					? [buffer]
					: [];
			return call<void>(
				"uploadTexture",
				{
					scope: request.scope,
					textureId: request.textureId,
					width: request.width,
					height: request.height,
					rgba,
				},
				transfer,
			);
		},
		releasePortableTexture: (textureId) =>
			call<void>("releaseTexture", { textureId }),
		close,
	};
}

function normalizeExportError(error: unknown): EngineError {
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
		code: "host-transport-error",
		message: error instanceof Error ? error.message : String(error),
	};
}

class RelayExportJob implements ExportJob {
	readonly jobId: string;
	readonly sessionId: string;
	private statusValue: ExportJobStatus = "queued";
	private latest: ExportProgressUpdate;
	private readonly listeners = new Set<
		(update: ExportProgressUpdate) => void
	>();
	private started: Promise<void> | null = null;
	private startError: unknown = null;
	private resultPromise: Promise<ExportResult> | null = null;
	private cancelPromise: Promise<void> | null = null;
	private disposed = false;

	constructor(
		jobId: string,
		sessionId: string,
		private readonly request: ExportJobRequest,
		private readonly call: RelayCall,
		private readonly remove: () => void,
	) {
		this.jobId = jobId;
		this.sessionId = sessionId;
		this.latest = {
			jobId,
			status: "queued",
			completedMicroseconds: 0,
			totalMicroseconds: Math.max(
				0,
				request.endMicroseconds - request.startMicroseconds,
			),
		};
	}

	/** Register the job with the main host. Must run after the engine has
	 * inserted this instance, so an immediate progress replay is not dropped. */
	start(): Promise<void> {
		if (this.started) return this.started;
		this.started = this.call<ExportStart>("export", {
			sessionId: this.sessionId,
			request: this.request,
		}).then(
			(value) => {
				if (typeof value?.status === "string")
					this.applyUpdate({ ...this.latest, status: value.status });
			},
			(error) => {
				this.startError = error;
				this.fail(error);
			},
		);
		return this.started;
	}

	get status(): ExportJobStatus {
		return this.statusValue;
	}

	progress(
		listener: (update: ExportProgressUpdate) => void,
	): SessionSubscription {
		listener(this.latest);
		if (!this.isTerminal() && !this.disposed) this.listeners.add(listener);
		return { unsubscribe: () => this.listeners.delete(listener) };
	}

	cancel(): Promise<void> {
		if (this.cancelPromise) return this.cancelPromise;
		if (this.isTerminal()) return Promise.resolve();
		this.cancelPromise = (async () => {
			await this.start();
			if (this.startError || this.isTerminal()) return;
			try {
				await this.call<void>("exportCancel", {
					jobId: this.jobId,
					sessionId: this.sessionId,
				});
			} finally {
				await this.result();
			}
		})();
		return this.cancelPromise;
	}

	result(): Promise<ExportResult> {
		if (this.resultPromise) return this.resultPromise;
		this.resultPromise = (async () => {
			try {
				await this.start();
				if (this.startError) throw this.startError;
				const result = await this.call<ExportResult>("exportResult", {
					jobId: this.jobId,
					sessionId: this.sessionId,
				});
				const normalized: ExportResult = { ...result, jobId: this.jobId };
				this.applyUpdate({
					jobId: this.jobId,
					status: normalized.status,
					completedMicroseconds:
						normalized.status === "succeeded"
							? this.latest.totalMicroseconds
							: this.latest.completedMicroseconds,
					totalMicroseconds: this.latest.totalMicroseconds,
					error: normalized.error,
				});
				return normalized;
			} catch (error) {
				this.fail(error);
				throw error;
			} finally {
				this.finish();
			}
		})();
		return this.resultPromise;
	}

	receive(update: ExportProgressUpdate): void {
		this.applyUpdate(update);
	}

	disposeLocal(): void {
		this.disposed = true;
		this.listeners.clear();
		this.remove();
	}

	private applyUpdate(update: ExportProgressUpdate): void {
		if (this.disposed) return;
		this.latest = { ...update, jobId: this.jobId };
		this.statusValue = this.latest.status;
		for (const listener of [...this.listeners]) listener(this.latest);
		if (this.isTerminal()) this.listeners.clear();
	}

	private fail(error: unknown): void {
		if (this.disposed) return;
		this.applyUpdate({
			...this.latest,
			status: "failed",
			error: normalizeExportError(error),
		});
	}

	private finish(): void {
		this.listeners.clear();
		this.remove();
	}

	private isTerminal(): boolean {
		return (
			this.statusValue === "succeeded" ||
			this.statusValue === "cancelled" ||
			this.statusValue === "failed"
		);
	}
}

class RelaySession implements HeadlessSession {
	private disposed = false;
	private readonly listeners = new Set<(event: SessionEvent) => void>();
	constructor(
		private descriptorValue: SessionDescriptor,
		private readonly call: RelayCall,
		private readonly remove: () => Promise<void>,
		private readonly createExport: (
			sessionId: string,
			request: ExportJobRequest,
		) => ExportJob,
		private readonly dropJobs: (sessionId: string) => void,
	) {}
	describe(): SessionDescriptor {
		return this.descriptorValue;
	}
	async snapshot(): Promise<ProjectDocument> {
		this.assertLive();
		return await this.call("snapshot", this.descriptorValue.sessionId);
	}
	async attachSurface(surface: RenderSurfaceDescriptor): Promise<void> {
		this.assertLive();
		await this.call("attachSurface", {
			sessionId: this.descriptorValue.sessionId,
			surface,
		});
	}
	async detachSurface(surfaceId: string): Promise<void> {
		this.assertLive();
		await this.call("detachSurface", {
			sessionId: this.descriptorValue.sessionId,
			surfaceId,
		});
	}
	async openMedia(source: MediaSourceDescriptor): Promise<MediaHandle> {
		this.assertLive();
		return await this.call("openMedia", {
			sessionId: this.descriptorValue.sessionId,
			source,
		});
	}
	async updateMediaMetadata(
		mediaId: string,
		metadata: Readonly<Record<string, unknown>>,
	): Promise<void> {
		this.assertLive();
		await this.call("updateMediaMetadata", {
			sessionId: this.descriptorValue.sessionId,
			mediaId,
			metadata,
		});
	}
	async closeMedia(mediaId: string): Promise<void> {
		this.assertLive();
		await this.call("closeMedia", {
			sessionId: this.descriptorValue.sessionId,
			mediaId,
		});
	}
	async releaseFrame(frameId: string): Promise<void> {
		this.assertLive();
		await this.call("releaseFrame", {
			sessionId: this.descriptorValue.sessionId,
			frameId,
		});
	}
	async selectProvider(
		request: SelectProviderRequest,
	): Promise<ProjectCommandResult> {
		this.assertLive();
		const result = await this.call<ProjectCommandResult>("selectProvider", {
			sessionId: this.descriptorValue.sessionId,
			request,
		});
		this.update(result);
		if (result.status !== "failed" || result.error.detail?.committed === true)
			await this.refreshDescriptor();
		return result;
	}
	async executeEdit(command: TimelineEditCommand): Promise<TimelineEditResult> {
		this.assertLive();
		return this.update(
			await this.call<TimelineEditResult>("executeEdit", {
				sessionId: this.descriptorValue.sessionId,
				command,
			}),
		);
	}
	async undoEdit(): Promise<TimelineEditResult> {
		this.assertLive();
		return this.update(
			await this.call<TimelineEditResult>(
				"undoEdit",
				this.descriptorValue.sessionId,
			),
		);
	}
	async redoEdit(): Promise<TimelineEditResult> {
		this.assertLive();
		return this.update(
			await this.call<TimelineEditResult>(
				"redoEdit",
				this.descriptorValue.sessionId,
			),
		);
	}
	async beginEditGroup(label: string): Promise<void> {
		this.assertLive();
		await this.call("beginEditGroup", {
			sessionId: this.descriptorValue.sessionId,
			label,
		});
	}
	async endEditGroup(): Promise<void> {
		this.assertLive();
		await this.call("endEditGroup", this.descriptorValue.sessionId);
	}
	async apply(command: ProjectCommand): Promise<ProjectCommandResult> {
		this.assertLive();
		const result = await this.call<ProjectCommandResult>("apply", {
			sessionId: this.descriptorValue.sessionId,
			command,
		});
		this.update(result);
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
	async render(request: SessionRenderRequest): Promise<SessionRenderResult> {
		this.assertLive();
		return await this.call("render", request);
	}
	export(request: ExportJobRequest): ExportJob {
		this.assertLive();
		return this.createExport(this.descriptorValue.sessionId, request);
	}

	subscribe(listener: (event: SessionEvent) => void): SessionSubscription {
		this.assertLive();
		this.listeners.add(listener);
		return { unsubscribe: () => this.listeners.delete(listener) };
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.markDisposed();
		try {
			await this.call<void>("dispose", this.descriptorValue.sessionId);
		} finally {
			this.dropJobs(this.descriptorValue.sessionId);
			await this.remove();
		}
	}

	markDisposed(): void {
		this.disposed = true;
		this.listeners.clear();
	}

	emit(event: SessionEvent): void {
		if (this.disposed) return;
		if (event.type === "project-patched") {
			if (event.revision.counter <= this.descriptorValue.revision.counter)
				return;
			this.descriptorValue = {
				...this.descriptorValue,
				revision: event.revision,
				...projectCommittedProviderState(this.descriptorValue, event.patch),
			};
		} else if (event.type === "state-changed") {
			this.descriptorValue = { ...this.descriptorValue, state: event.next };
		}
		for (const listener of this.listeners) listener(event);
	}
	private assertLive(): void {
		if (this.disposed)
			throw {
				code: "session-disposed",
				message: "Tauri relay session already disposed",
				detail: { sessionId: this.descriptorValue.sessionId },
			};
	}
	private update<T extends ProjectCommandResult | TimelineEditResult>(
		result: T,
	): T {
		if (
			result.status === "applied" &&
			result.nextRevision.counter > this.descriptorValue.revision.counter
		)
			this.descriptorValue = {
				...this.descriptorValue,
				revision: result.nextRevision,
			};
		return result;
	}

	/** Refresh actual lease identities; never silently keep stale execution state. */
	private async refreshDescriptor(): Promise<void> {
		try {
			this.descriptorValue = await this.call<SessionDescriptor>(
				"describe",
				this.descriptorValue.sessionId,
			);
		} catch (cause) {
			throw new Error(
				"Provider selection committed, but live descriptor refresh failed",
				{ cause },
			);
		}
	}
}

export type {
	RelayEvent,
	RelayExportProgress,
	RelayMessage,
	RelayRequest,
	RelayResponse,
};
