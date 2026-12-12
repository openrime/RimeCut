import type {
	ExportJob,
	ExportJobStatus,
	ExportProgressUpdate,
	ExportResult,
	HeadlessSession,
} from "@rimecut/api/headless";
import type { TauriPublicExportFallback } from "./tauri-engine";
import type { RuntimeEngineLease } from "./runtime-engine";

export function createPublicExportFallback(
	createPublic: () => Promise<RuntimeEngineLease>,
): TauriPublicExportFallback {
	return ({ request, document, mediaSources }) => {
		const listeners = new Set<(update: ExportProgressUpdate) => void>();
		let status: ExportJobStatus = "queued";
		let execution: Promise<ExportResult> | null = null;
		let cancelRequested = request.signal?.aborted ?? false;
		let activeJob: ExportJob | null = null;
		const abort = new AbortController();
		const abortFromRequest = (): void => {
			cancelRequested = true;
			abort.abort(request.signal?.reason);
			void cancel();
		};
		const run = async (): Promise<ExportResult> => {
			if (execution) return execution;
			status = "running";
			execution = (async () => {
				let lease: RuntimeEngineLease | null = null;
				let session: HeadlessSession | null = null;
				let subscription: { unsubscribe(): void } | null = null;
				try {
					lease = await createPublic();
					session = await lease.engine.openSession({ document });
					for (const source of mediaSources) await session.openMedia(source);
					const publicRequest = {
						...request,
						signal: abort.signal,
						sessionId: session.describe().sessionId,
					};
					activeJob = session.export(publicRequest);
					if (cancelRequested) await activeJob.cancel();
					subscription = activeJob.progress((update) => {
						status = update.status;
						for (const listener of listeners) listener(update);
					});
					const result = await activeJob.result();
					status = result.status;
					return {
						...result,
						jobId: request.jobId,
						output: result.output
							? { ...result.output, destination: request.destination }
							: undefined,
					};
				} catch (error) {
					status = "failed";
					return {
						jobId: request.jobId,
						status: "failed",
						error: {
							code: "export-failed",
							message: error instanceof Error ? error.message : String(error),
							detail: {},
						},
					};
				} finally {
					subscription?.unsubscribe();
					try {
						await session?.dispose();
					} finally {
						await lease?.dispose();
					}
					request.signal?.removeEventListener("abort", abortFromRequest);
				}
			})();
			return execution;
		};
		const cancel = async (): Promise<void> => {
			cancelRequested = true;
			abort.abort();
			if (activeJob) await activeJob.cancel();
			else await run();
		};
		request.signal?.addEventListener("abort", abortFromRequest, { once: true });
		return {
			jobId: request.jobId,
			get status() {
				return status;
			},
			cancel,
			progress(listener) {
				listeners.add(listener);
				return { unsubscribe: () => listeners.delete(listener) };
			},
			result: run,
		};
	};
}
