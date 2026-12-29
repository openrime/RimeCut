import type {
	WorkerProviderRequest,
	WorkerProviderMessage,
} from "./worker-provider-protocol";
import type {
	ExportJob,
	ExportJobRequest,
	ExportJobStatus,
	ExportProgressUpdate,
	ExportResult,
	HeadlessEngine,
	HeadlessSession,
	ProjectCommand,
	SessionOpenOptions,
	SessionRenderRequest,
	SessionSubscription,
} from "@rimecut/api/headless";
import type {
	RelayEvent,
	RelayExportProgress,
	RelayRequest,
	RelayResponse,
} from "./tauri-relay-engine";
import {
	hasNativePoolStage,
	normalizeExportError,
	type TauriInvoke,
	type TauriEventListen,
} from "./tauri-engine";
import { commitStagedPoolOutput } from "./pool-commit";

export type RelayPost = (
	message:
		| RelayResponse
		| RelayEvent
		| RelayExportProgress
		| WorkerProviderMessage,
) => void;

export interface RelayHost {
	dispatch(request: RelayRequest): Promise<void>;
	dispose(): Promise<void>;
}

/** Binary texture upload forwarded to the shell's GPU command boundary. */
export interface RelayTextureUpload {
	readonly textureId: string;
	readonly width: number;
	readonly height: number;
	readonly rgba: Uint8Array;
}

interface ActiveExport {
	readonly job: ExportJob;
	readonly jobId: string;
	readonly sessionId: string;
	subscription: SessionSubscription | null;
	resultPromise: Promise<ExportResult> | null;
	deliveryPromise: Promise<ExportResult> | null;
}

export function serializeRelayError(error: unknown): unknown {
	if (typeof error === "object" && error !== null) {
		const value = error as {
			code?: unknown;
			message?: unknown;
			detail?: unknown;
		};
		if (typeof value.code === "string" || typeof value.message === "string") {
			return {
				code: value.code,
				message: value.message ?? String(error),
				detail: value.detail,
			};
		}
	}
	return {
		code: "host-message-invalid",
		message: error instanceof Error ? error.message : String(error),
	};
}

function payloadRecord(payload: unknown): Record<string, unknown> {
	if (typeof payload !== "object" || payload === null)
		throw {
			code: "host-message-invalid",
			message: "relay payload must be an object",
		};
	return payload as Record<string, unknown>;
}

/**
 * Main-thread side of the Tauri headless relay. It owns the native engine
 * sessions plus the export jobs those sessions hand out, so a Worker can
 * start, observe, cancel and drain the exact job the native adapter created.
 */
export function createRelayHost(
	engine: HeadlessEngine,
	post: RelayPost,
	options: {
		readonly invoke: TauriInvoke;
		readonly listen?: TauriEventListen;
		/** Raw RGBA upload; kept separate from JSON invoke args. */
		readonly uploadTexture?: (request: RelayTextureUpload) => Promise<void>;
		readonly releaseTexture?: (textureId: string) => Promise<void>;
		readonly hostProviderCompletion?: (
			request: WorkerProviderRequest,
			error: unknown,
		) => void;
		readonly hostProviderLifecycle?: (
			request: WorkerProviderRequest,
		) => Promise<boolean>;
		readonly hostProviderDisposeSession?: (sessionId: string) => Promise<void>;
		readonly isClosing?: () => boolean;
	},
): RelayHost {
	const sessions = new Map<string, HeadlessSession>();
	const hostLifecycleRequests = new Map<string, WorkerProviderRequest>();
	const providerSubscriptions = new Map<string, () => Promise<void> | void>();
	const sessionSubscriptions = new Map<string, SessionSubscription>();
	const exports = new Map<string, ActiveExport>();
	/**
	 * Host-uploaded bitmap textures per Session. Rust's portable texture
	 * lifecycle only tracks textures it materialized itself, so the relay owns
	 * native-texture uploads and releases them when the Session disposes.
	 */
	const portableUploads = new Map<string, Set<string>>();
	let closing = false;
	const providerCleanups = new Map<
		string,
		{ sessionId: string; resolve: () => void; reject: (error: unknown) => void }
	>();

	const releasePortableUploads = async (scope: string): Promise<void> => {
		const ids = portableUploads.get(scope);
		portableUploads.delete(scope);
		const release = options.releaseTexture;
		if (!ids || !release) return;
		await Promise.all(
			[...ids].map((textureId) => release(textureId).catch(() => undefined)),
		);
	};

	const removeExport = (entry: ActiveExport): void => {
		entry.subscription?.unsubscribe();
		entry.subscription = null;
		if (exports.get(entry.jobId) === entry) exports.delete(entry.jobId);
	};

	const dispatch = async (request: RelayRequest): Promise<void> => {
		try {
			if (
				request.method !== "workerProviderComplete" &&
				request.method !== "workerProviderDisposed" &&
				(closing || options.isClosing?.())
			)
				throw { code: "host-disposed", message: "Tauri relay is closing" };
			const value = await execute(request);
			post({ id: request.id, ok: true, value } satisfies RelayResponse);
		} catch (error) {
			post({
				id: request.id,
				ok: false,
				error: serializeRelayError(error),
			} satisfies RelayResponse);
		}
	};

	const execute = async (request: RelayRequest): Promise<unknown> => {
		switch (request.method) {
			case "listCapabilities":
				return engine.listCapabilities();
			case "openSession": {
				const open = request.payload as SessionOpenOptions & {
					workerProviders?: { descriptors: unknown[] };
				};
				let unlisten: (() => Promise<void> | void) | undefined;
				const provisional = new Set<string>();
				const channel = `rimecut:headless:worker-open:${crypto.randomUUID()}`;
				if (open.workerProviders) {
					if (!options.listen)
						throw new Error("Worker provider event transport is unavailable");
					unlisten = await options.listen<WorkerProviderRequest>(
						channel,
						(request) => {
							provisional.add(request.sessionId);
							hostLifecycleRequests.set(request.requestId, request);
							if (options.hostProviderLifecycle) {
								void options
									.hostProviderLifecycle(request)
									.then(async (handled) => {
										if (!handled) {
											post({ kind: "worker-provider", request });
											return;
										}
										hostLifecycleRequests.delete(request.requestId);
										await options.invoke("headless_complete_worker_provider", {
											sessionId: request.sessionId,
											requestId: request.requestId,
										});
									})
									.catch(async (error) => {
										options.hostProviderCompletion?.(request, error);
										hostLifecycleRequests.delete(request.requestId);
										await options.invoke("headless_complete_worker_provider", {
											sessionId: request.sessionId,
											requestId: request.requestId,
											error: {
												code: "provider-runtime-error",
												message:
													error instanceof Error
														? error.message
														: String(error),
											},
										});
									});
							} else post({ kind: "worker-provider", request });
						},
					);
				}
				let session: HeadlessSession;
				try {
					session = await engine.openSession({
						...open,
						...(open.workerProviders
							? { workerProviders: { ...open.workerProviders, channel } }
							: {}),
					} as SessionOpenOptions);
				} catch (error) {
					const errors: unknown[] = [error];
					for (const sessionId of provisional) {
						try {
							await new Promise<void>((resolve, reject) => {
								const requestId = crypto.randomUUID();
								providerCleanups.set(requestId, { sessionId, resolve, reject });
								try {
									post({
										kind: "worker-provider-dispose",
										sessionId,
										requestId,
									});
								} catch (error) {
									providerCleanups.delete(requestId);
									reject(error);
								}
							});
						} catch (cleanupError) {
							errors.push(cleanupError);
						}
						try {
							await options.hostProviderDisposeSession?.(sessionId);
						} catch (cleanupError) {
							errors.push(cleanupError);
						}
					}
					try {
						await unlisten?.();
					} catch (cleanupError) {
						errors.push(cleanupError);
					}
					if (errors.length > 1)
						throw new AggregateError(
							errors,
							"Worker provider open and cleanup failed",
						);
					throw error;
				}
				const sessionId = session.describe().sessionId;
				if (unlisten) providerSubscriptions.set(sessionId, unlisten);
				sessions.set(sessionId, session);
				sessionSubscriptions.set(
					sessionId,
					session.subscribe((event) =>
						post({ kind: "event", sessionId, event }),
					),
				);
				return session.describe();
			}
			default:
				break;
		}

		const payload =
			typeof request.payload === "string"
				? undefined
				: payloadRecord(request.payload);
		if (request.method === "workerProviderDisposed") {
			const requestId = payload?.requestId as string;
			const cleanup = providerCleanups.get(requestId);
			if (!cleanup || cleanup.sessionId !== payload?.sessionId)
				throw new Error("Unknown Worker provider cleanup receipt");
			providerCleanups.delete(requestId);
			if (payload?.error) cleanup.reject(payload.error);
			else cleanup.resolve();
			return undefined;
		}
		if (request.method === "uploadTexture") {
			const scope = payload?.scope;
			const textureId = payload?.textureId;
			const width = payload?.width;
			const height = payload?.height;
			const rgba = payload?.rgba;
			if (typeof scope !== "string" || scope.length === 0)
				throw {
					code: "host-message-invalid",
					message: "relay texture upload scope is required",
				};
			if (typeof textureId !== "string" || textureId.length === 0)
				throw {
					code: "host-message-invalid",
					message: "relay texture upload id is required",
				};
			if (
				typeof width !== "number" ||
				typeof height !== "number" ||
				!Number.isInteger(width) ||
				!Number.isInteger(height) ||
				width <= 0 ||
				height <= 0
			)
				throw {
					code: "host-message-invalid",
					message: "relay texture upload dimensions are invalid",
					detail: { textureId },
				};
			if (!(rgba instanceof Uint8Array))
				throw {
					code: "host-message-invalid",
					message: "relay texture upload requires a binary RGBA body",
					detail: { textureId },
				};
			if (!options.uploadTexture)
				throw {
					code: "host-transport-error",
					message: "this host has no native texture upload boundary",
				};
			await options.uploadTexture({ textureId, width, height, rgba });
			const owned = portableUploads.get(scope) ?? new Set<string>();
			portableUploads.set(scope, owned);
			owned.add(textureId);
			return undefined;
		}
		if (request.method === "releaseTexture") {
			const textureId = payload?.textureId;
			if (typeof textureId !== "string" || textureId.length === 0)
				throw {
					code: "host-message-invalid",
					message: "relay texture release id is required",
				};
			if (!options.releaseTexture)
				throw {
					code: "host-transport-error",
					message: "this host has no native texture release boundary",
				};
			for (const owned of portableUploads.values()) owned.delete(textureId);
			await options.releaseTexture(textureId);
			return undefined;
		}
		if (
			request.method === "exportResult" ||
			request.method === "exportCancel"
		) {
			const jobId = payload?.jobId;
			if (typeof jobId !== "string")
				throw {
					code: "host-message-invalid",
					message: "relay export jobId is required",
				};
			const entry = exports.get(jobId);
			if (!entry)
				throw {
					code: "export-failed",
					message: `unknown export job: ${jobId}`,
					detail: { jobId },
				};
			const requestedSessionId = payload?.sessionId;
			if (
				typeof requestedSessionId === "string" &&
				requestedSessionId !== entry.sessionId
			)
				throw {
					code: "host-message-invalid",
					message: "export request sessionId does not match the active job",
					detail: { jobId },
				};
			if (request.method === "exportResult") return awaitExportResult(jobId);
			await entry.job.cancel();
			return undefined;
		}
		const sessionId =
			typeof request.payload === "string"
				? request.payload
				: payload?.sessionId;
		if (typeof sessionId !== "string")
			throw {
				code: "host-message-invalid",
				message: "relay sessionId is required",
			};
		if (request.method === "workerProviderComplete") {
			const pending = hostLifecycleRequests.get(String(payload?.requestId));
			if (pending && pending.sessionId === sessionId) {
				options.hostProviderCompletion?.(pending, payload?.error);
				hostLifecycleRequests.delete(String(payload?.requestId));
			}
			return options.invoke("headless_complete_worker_provider", {
				sessionId,
				requestId: payload?.requestId,
				error: payload?.error ?? null,
			});
		}
		const session = sessions.get(sessionId);
		if (!session)
			throw {
				code: "session-invalid",
				message: `no session for id "${sessionId}"`,
				detail: { sessionId },
			};

		switch (request.method) {
			case "describe":
				return session.describe();
			case "snapshot":
				return session.snapshot();
			case "attachSurface":
				return session.attachSurface(
					payload?.surface as Parameters<HeadlessSession["attachSurface"]>[0],
				);
			case "detachSurface":
				return session.detachSurface(payload?.surfaceId as string);
			case "openMedia":
				return session.openMedia(
					payload?.source as Parameters<HeadlessSession["openMedia"]>[0],
				);
			case "updateMediaMetadata":
				return session.updateMediaMetadata(
					payload?.mediaId as string,
					payload?.metadata as Readonly<Record<string, unknown>>,
				);
			case "closeMedia":
				return session.closeMedia(payload?.mediaId as string);
			case "releaseFrame":
				return session.releaseFrame(payload?.frameId as string);
			case "selectProvider":
				return session.selectProvider(
					payload?.request as Parameters<HeadlessSession["selectProvider"]>[0],
				);
			case "executeEdit":
				return session.executeEdit(
					payload?.command as Parameters<HeadlessSession["executeEdit"]>[0],
				);
			case "undoEdit":
				return session.undoEdit();
			case "redoEdit":
				return session.redoEdit();
			case "beginEditGroup":
				return session.beginEditGroup(payload?.label as string);
			case "endEditGroup":
				return session.endEditGroup();
			case "apply":
				return session.apply(payload?.command as ProjectCommand);
			case "render":
				return session.render(request.payload as SessionRenderRequest);
			case "export":
				return startExport(session, sessionId, payload?.request);
			case "dispose":
				return await disposeSession(sessionId);
			default:
				throw {
					code: "host-message-invalid",
					message: `unknown relay method ${request.method}`,
				};
		}
	};

	const startExport = (
		session: HeadlessSession,
		sessionId: string,
		value: unknown,
	): { readonly jobId: string; readonly status: ExportJobStatus } => {
		const request = value as ExportJobRequest | undefined;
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
		if (request.sessionId !== sessionId)
			throw {
				code: "host-message-invalid",
				message: "export request sessionId does not match relay sessionId",
				detail: { jobId: request.jobId },
			};
		if (exports.has(request.jobId))
			throw {
				code: "export-failed",
				message: `export job already active: ${request.jobId}`,
				detail: { jobId: request.jobId },
			};
		const job = session.export(request);
		const entry: ActiveExport = {
			job,
			jobId: request.jobId,
			sessionId,
			subscription: null,
			resultPromise: null,
			deliveryPromise: null,
		};
		exports.set(entry.jobId, entry);
		const poolDestination = request.destination.kind === "pool";
		const stopOnTerminal = (update: ExportProgressUpdate): void => {
			// A pool job only succeeds after the relay has committed the staged
			// bytes to browser OPFS. The terminal native success snapshot must
			// not reach the Worker before that commit.
			const terminalSuccess = update.status === "succeeded" && poolDestination;
			if (!terminalSuccess)
				post({ kind: "export-progress", jobId: entry.jobId, update });
			if (
				update.status !== "succeeded" &&
				update.status !== "cancelled" &&
				update.status !== "failed"
			)
				return;
			entry.subscription?.unsubscribe();
			entry.subscription = null;
		};
		entry.subscription = job.progress(stopOnTerminal);
		if (
			entry.subscription &&
			(job.status === "succeeded" ||
				job.status === "cancelled" ||
				job.status === "failed")
		) {
			entry.subscription.unsubscribe();
			entry.subscription = null;
		}
		return { jobId: entry.jobId, status: job.status };
	};

	const awaitExportResult = async (value: unknown): Promise<ExportResult> => {
		const jobId = value as string;
		const entry = exports.get(jobId);
		if (!entry)
			throw {
				code: "export-failed",
				message: `unknown export job: ${jobId}`,
				detail: { jobId },
			};
		if (entry.deliveryPromise) return entry.deliveryPromise;
		const pendingResult = entry.resultPromise ?? entry.job.result();
		entry.resultPromise = pendingResult;
		const delivery = (async (): Promise<ExportResult> => {
			try {
				const result = await pendingResult;
				const completed: ExportResult = { ...result, jobId: entry.jobId };
				if (
					completed.status === "succeeded" &&
					completed.output?.destination.kind === "pool" &&
					hasNativePoolStage(result)
				) {
					try {
						await commitStagedPoolOutput({
							invoke: options.invoke,
							jobId: entry.jobId,
							destination: completed.output.destination,
							mimeType: completed.output.mimeType,
						});
					} catch (error) {
						return {
							jobId: entry.jobId,
							status: "failed",
							error: normalizeExportError(error),
						};
					}
				}
				return completed;
			} finally {
				removeExport(entry);
			}
		})();
		entry.deliveryPromise = delivery;
		return delivery;
	};

	const disposeSession = async (sessionId: string): Promise<void> => {
		const session = sessions.get(sessionId);
		if (!session) return;
		const owned = [...exports.values()].filter(
			(entry) => entry.sessionId === sessionId,
		);
		const errors: unknown[] = [];
		for (const entry of owned) {
			try {
				await entry.job.cancel();
			} catch (error) {
				errors.push(error);
			}
			// A pool commit may still be streaming the stage file. Let it finish
			// (success or release-on-failure) before session disposal can remove
			// the stage binding.
			await entry.deliveryPromise?.catch(() => undefined);
		}
		try {
			// Host uploads are not in Rust's portable texture set; release them
			// before the native Session drops its GPU state.
			await releasePortableUploads(sessionId);
			await session.dispose();
		} catch (error) {
			errors.push(error);
		} finally {
			sessions.delete(sessionId);
			await providerSubscriptions.get(sessionId)?.();
			providerSubscriptions.delete(sessionId);
			for (const [id, request] of hostLifecycleRequests) {
				if (request.sessionId === sessionId) hostLifecycleRequests.delete(id);
			}
			await options.hostProviderDisposeSession?.(sessionId);
			sessionSubscriptions.get(sessionId)?.unsubscribe();
			sessionSubscriptions.delete(sessionId);
			for (const entry of owned) removeExport(entry);
		}
		if (errors.length === 1) throw errors[0];
		if (errors.length > 1)
			throw new AggregateError(
				errors,
				`Tauri session ${sessionId} cleanup failed`,
			);
	};

	return {
		dispatch,
		async dispose() {
			closing = true;
			const errors: unknown[] = [];
			for (const sessionId of [...sessions.keys()]) {
				try {
					await disposeSession(sessionId);
				} catch (error) {
					errors.push(error);
				}
			}
			for (const entry of [...exports.values()]) removeExport(entry);
			if (errors.length)
				throw new AggregateError(errors, "native Session cleanup failed");
		},
	};
}
