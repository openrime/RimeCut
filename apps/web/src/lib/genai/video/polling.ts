import type {
	VideoCredentials,
	VideoProviderAdapter,
	VideoTaskSnapshot,
} from "./types";

export async function pollVideoTask({
	adapter,
	credentials,
	taskId,
	signal,
	onProgress,
}: {
	adapter: VideoProviderAdapter;
	credentials: VideoCredentials;
	taskId: string;
	signal: AbortSignal;
	onProgress?: (snapshot: VideoTaskSnapshot) => void;
}): Promise<VideoTaskSnapshot> {
	let attempt = 0;
	while (!signal.aborted) {
		const snapshot = await adapter.get(credentials, taskId, signal);
		onProgress?.(snapshot);
		if (
			snapshot.status === "succeeded" ||
			snapshot.status === "failed" ||
			snapshot.status === "cancelled"
		) {
			return snapshot;
		}
		const delay =
			adapter.pollingDelaysMs[
				Math.min(attempt++, adapter.pollingDelaysMs.length - 1)
			];
		if (signal.aborted) throw new DOMException("Aborted", "AbortError");
		await new Promise<void>((resolve, reject) => {
			const handleAbort = () => {
				clearTimeout(timer);
				signal.removeEventListener("abort", handleAbort);
				reject(new DOMException("Aborted", "AbortError"));
			};
			const timer = setTimeout(() => {
				signal.removeEventListener("abort", handleAbort);
				resolve();
			}, delay);
			signal.addEventListener("abort", handleAbort, { once: true });
		});
	}
	throw new DOMException("Aborted", "AbortError");
}
