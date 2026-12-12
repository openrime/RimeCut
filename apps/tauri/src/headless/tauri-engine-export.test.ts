import { describe, expect, test } from "bun:test";
import type {
	ExportJobRequest,
	ExportJobStatus,
	ExportProgressUpdate,
	ExportResult,
	MediaSourceDescriptor,
	ProjectDocument,
	SessionDescriptor,
} from "@rimecut/api/headless";
import { TauriHeadlessEngine, type TauriInvoke } from "./tauri-engine";

const document: ProjectDocument = {
	projectId: "fallback-project",
	schemaVersion: 2,
	revision: { counter: 4, hash: "4".repeat(64) },
	metadata: {
		title: "Captured document",
		createdAtMs: 0,
		updatedAtMs: 0,
		host: { platform: "windows", appVersion: "0.5.0" },
	},
	providers: {},
	timeline: {
		durationMicroseconds: 1_000_000,
		frameRateNumerator: 30,
		frameRateDenominator: 1,
		sampleRate: 48_000,
		channels: 2,
	},
	scenes: [],
};

const sessionDescriptor: SessionDescriptor = {
	sessionId: "fallback-session",
	state: "ready",
	projectId: document.projectId,
	revision: document.revision,
	providers: {},
};

function destination(locator: string): MediaSourceDescriptor {
	return { mediaId: "output", kind: "native-path", locator };
}

function exportRequest(jobId: string): ExportJobRequest {
	return {
		sessionId: sessionDescriptor.sessionId,
		jobId,
		sceneId: "scene",
		destination: destination("output.mp4"),
		startMicroseconds: 0,
		endMicroseconds: 1_000_000,
		documentRevision: 4,
		encoderConfig: { includeAudio: true },
	};
}

function fakeFallbackJob(
	jobId: string,
	status: Extract<ExportJobStatus, "succeeded" | "cancelled" | "failed">,
): ExportResult {
	return {
		jobId,
		status,
		output:
			status === "succeeded"
				? {
						destination: destination("public-output.mp4"),
						mimeType: "video/mp4",
						byteLength: 3,
						providerId: "org.rimecut.web-codec",
					}
				: undefined,
	};
}

function createFallbackJob(jobId: string) {
	const listeners = new Set<(update: ExportProgressUpdate) => void>();
	const result = fakeFallbackJob(jobId, "succeeded");
	let status: ExportJobStatus = "queued";
	let cancelled = false;
	return {
		jobId,
		get status() {
			return status;
		},
		async cancel() {
			cancelled = true;
			status = "cancelled";
			for (const listener of listeners)
				listener({
					jobId,
					status,
					completedMicroseconds: 0,
					totalMicroseconds: 0,
				});
		},
		progress(listener: (update: ExportProgressUpdate) => void) {
			listeners.add(listener);
			return { unsubscribe: () => listeners.delete(listener) };
		},
		async result() {
			status = cancelled ? "cancelled" : result.status;
			return cancelled ? { jobId, status: "cancelled" as const } : result;
		},
	};
}

describe("Tauri export fallback binding", () => {
	test("rejects a fallback whose invocation snapshot is newer than the caller revision", async () => {
		let fallbackCalls = 0;
		const invoke: TauriInvoke = async <T>(cmd: string): Promise<T> => {
			if (cmd === "headless_open_session") return sessionDescriptor as T;
			if (cmd === "headless_snapshot")
				return {
					...document,
					revision: { counter: 5, hash: "5".repeat(64) },
				} as T;
			if (cmd === "headless_export_start")
				throw {
					code: "provider-unavailable",
					message: "native codec unavailable",
					detail: { fallback: "public-web" },
				};
			if (cmd === "headless_dispose") return undefined as T;
			throw new Error(`unexpected command ${cmd}`);
		};
		const engine = new TauriHeadlessEngine({
			invoke,
			capabilities: [],
			listen: async () => () => {},
			publicExportFallback: () => {
				fallbackCalls += 1;
				return createFallbackJob("export-revision");
			},
		});
		const session = await engine.openSession({ document });
		const job = session.export(exportRequest("export-revision"));
		const result = await job.result();
		expect(result.status).toBe("failed");
		expect(result.error?.message).toContain(
			"revision 4 does not match captured revision 5",
		);
		expect(fallbackCalls).toBe(0);
		expect(job.status).toBe("failed");
		await session.dispose();
	});

	test("binds the invocation document, revision and sources without rolling back descriptor state", async () => {
		const snapshot = Promise.withResolvers<ProjectDocument>();
		type Handler = (payload: { sessionId: string; event: unknown }) => void;
		const listeners = new Map<string, Handler>();
		let currentDocument = document;
		const initialSource: MediaSourceDescriptor = {
			mediaId: "clip",
			kind: "native-path",
			locator: "invocation-source.mp4",
			telemetry: { telemetryStatus: "pending" },
		};
		const changedSource: MediaSourceDescriptor = {
			mediaId: "clip",
			kind: "native-path",
			locator: "later-source.mp4",
		};
		const invoke: TauriInvoke = async <T>(
			cmd: string,
			args?: Record<string, unknown>,
		): Promise<T> => {
			if (cmd === "headless_open_session") return sessionDescriptor as T;
			if (cmd === "headless_snapshot") return snapshot.promise as T;
			if (cmd === "headless_open_media") {
				const source = (args as { source: MediaSourceDescriptor }).source;
				return { mediaId: source.mediaId } as T;
			}
			if (cmd === "headless_update_media_metadata") return undefined as T;
			if (cmd === "headless_export_start")
				throw {
					code: "provider-unavailable",
					message: "native codec unavailable",
					detail: { fallback: "public-web" },
				};
			if (cmd === "headless_dispose") return undefined as T;
			throw new Error(`unexpected command ${cmd}`);
		};
		let fallbackContext:
			| {
					request: ExportJobRequest;
					document: ProjectDocument;
					mediaSources: readonly MediaSourceDescriptor[];
			  }
			| undefined;
		const engine = new TauriHeadlessEngine({
			invoke,
			capabilities: [],
			listen: async (event, handler) => {
				listeners.set(event, handler as Handler);
				return () => {
					listeners.delete(event);
				};
			},
			publicExportFallback: (context) => {
				fallbackContext = context;
				return createFallbackJob(context.request.jobId);
			},
		});
		const session = await engine.openSession({ document });
		session.subscribe(() => {});
		await session.openMedia(initialSource);
		await session.updateMediaMetadata(initialSource.mediaId, {
			telemetryStatus: "ready",
			gyro: { hasImu: true },
		});
		const job = session.export(exportRequest("export-immutable"));
		// Concurrent document and source changes after invocation.
		currentDocument = {
			...currentDocument,
			revision: { counter: 5, hash: "5".repeat(64) },
			metadata: { ...currentDocument.metadata, title: "Later document" },
		};
		await session.openMedia(changedSource);
		const eventName = `rimecut:headless:session:${sessionDescriptor.sessionId}`;
		listeners.get(eventName)?.({
			sessionId: sessionDescriptor.sessionId,
			event: {
				type: "project-patched",
				revision: { counter: 5, hash: "5".repeat(64) },
				patch: { ops: [] },
			},
		});
		const resultPromise = job.result();
		await Promise.resolve();
		snapshot.resolve(document);
		const result = await resultPromise;
		expect(result.status).toBe("succeeded");
		expect(result.jobId).toBe("export-immutable");
		expect(result.output?.destination).toEqual(destination("output.mp4"));
		expect(fallbackContext?.document.revision.counter).toBe(4);
		expect(fallbackContext?.document.metadata.title).toBe("Captured document");
		expect(fallbackContext?.request.documentRevision).toBe(4);
		expect(fallbackContext?.request.encoderConfig).toEqual({
			includeAudio: true,
		});
		expect(fallbackContext?.mediaSources).toEqual([
			{
				...initialSource,
				telemetry: { telemetryStatus: "ready", gyro: { hasImu: true } },
			},
		]);
		expect(currentDocument.revision.counter).toBe(5);
		expect(session.describe().revision.counter).toBe(5);
		await session.dispose();
	});

	for (const termination of ["abort", "dispose", "cancel"] as const) {
		test(`native fallback retains progress and ${termination} ownership`, async () => {
			const request = exportRequest(`fallback-${termination}`);
			const controller = new AbortController();
			const nativeResult = Promise.withResolvers<ExportResult>();
			const polled = Promise.withResolvers<void>();
			const fallbackStarted = Promise.withResolvers<void>();
			const terminal = Promise.withResolvers<ExportResult>();
			const snapshot = Promise.withResolvers<ProjectDocument>();
			if (termination !== "cancel") snapshot.resolve(document);
			const fallbackError = {
				code: "provider-unavailable" as const,
				message: "native codec unavailable",
				detail: { fallback: "public-web" },
			};
			let fallbackCancels = 0;
			let nativeCancels = 0;
			let fallbackProgress:
				| ((update: ExportProgressUpdate) => void)
				| undefined;
			const invoke: TauriInvoke = async <T>(cmd: string): Promise<T> => {
				if (cmd === "headless_open_session") return sessionDescriptor as T;
				if (cmd === "headless_snapshot") return snapshot.promise as T;
				if (cmd === "headless_export_start") return "running" as T;
				if (cmd === "headless_export_progress") {
					polled.resolve();
					return {
						jobId: request.jobId,
						status: termination === "cancel" ? "running" : "failed",
						error: fallbackError,
						completedMicroseconds: 0,
						totalMicroseconds: 1_000_000,
					} as T;
				}
				if (cmd === "headless_export_result") return nativeResult.promise as T;
				if (cmd === "headless_export_cancel") {
					nativeCancels += 1;
					throw new Error("unknown export job: native job already removed");
				}
				if (cmd === "headless_dispose") return undefined as T;
				throw new Error(`unexpected command ${cmd}`);
			};
			const engine = new TauriHeadlessEngine({
				invoke,
				capabilities: [],
				listen: async () => () => {},
				publicExportFallback: () => {
					fallbackStarted.resolve();
					return {
						jobId: request.jobId,
						status: "running",
						async cancel() {
							fallbackCancels += 1;
							terminal.resolve({ jobId: request.jobId, status: "cancelled" });
						},
						progress(listener) {
							fallbackProgress = listener;
							return {
								unsubscribe() {
									fallbackProgress = undefined;
								},
							};
						},
						result: () => terminal.promise,
					};
				},
			});
			const session = await engine.openSession({ document });
			const job = session.export({ ...request, signal: controller.signal });
			const updates: ExportProgressUpdate[] = [];
			job.progress((update) => updates.push(update));
			const result = job.result();
			try {
				await polled.promise;
				await Promise.resolve();
				nativeResult.resolve({
					jobId: request.jobId,
					status: "failed",
					error: fallbackError,
				});
				if (termination === "cancel") {
					// Drain native-result microtasks without resolving the captured
					// snapshot: cancellation occurs before a fallback job exists.
					await new Promise<void>((resolve) => setImmediate(resolve));
					const cancellation = job.cancel();
					void cancellation.catch(() => undefined);
					snapshot.resolve(document);
					await cancellation;
					expect(fallbackCancels).toBe(1);
					expect(nativeCancels).toBe(0);
					expect(await result).toMatchObject({ status: "cancelled" });
					return;
				}
				await fallbackStarted.promise;
				fallbackProgress?.({
					jobId: request.jobId,
					status: "running",
					completedMicroseconds: 400_000,
					totalMicroseconds: 1_000_000,
				});
				expect(updates.at(-1)).toMatchObject({
					status: "running",
					completedMicroseconds: 400_000,
				});
				if (termination === "abort") controller.abort();
				else if (termination === "dispose") await session.dispose();
				else await job.cancel();
				expect(fallbackCancels).toBe(1);
				expect(nativeCancels).toBe(0);
				expect(await result).toMatchObject({ status: "cancelled" });
			} finally {
				snapshot.resolve(document);
				terminal.resolve({ jobId: request.jobId, status: "cancelled" });
				await result;
				await session.dispose();
			}
		});
	}
});
