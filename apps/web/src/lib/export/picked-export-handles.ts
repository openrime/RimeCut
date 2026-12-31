/**
 * Zero-dependency registry for forwarding a pre-picked browser
 * `FileSystemFileHandle` from `RendererManager` across `WorkerSession.export`
 * into `worker-exporter` without pulling UI or platform shims into Worker
 * bundles.
 */

const pendingMainPickedHandles = new Map<string, FileSystemFileHandle>();
const activeWorkerPickedHandles = new Map<string, FileSystemFileHandle>();

export function registerPendingExportPickedFileHandle(
	jobId: string,
	handle: FileSystemFileHandle,
): void {
	pendingMainPickedHandles.set(jobId, handle);
}

export function takePendingExportPickedFileHandle(
	jobId: string,
): FileSystemFileHandle | undefined {
	const handle = pendingMainPickedHandles.get(jobId);
	if (handle) pendingMainPickedHandles.delete(jobId);
	return handle;
}

export function registerWorkerExportPickedFileHandle(
	jobId: string,
	handle: FileSystemFileHandle,
): void {
	activeWorkerPickedHandles.set(jobId, handle);
}

export function clearWorkerExportPickedFileHandle(jobId: string): void {
	activeWorkerPickedHandles.delete(jobId);
}

export function takeWorkerExportPickedFileHandle(
	jobId: string,
): FileSystemFileHandle | undefined {
	const handle = activeWorkerPickedHandles.get(jobId);
	if (handle) activeWorkerPickedHandles.delete(jobId);
	return handle;
}
