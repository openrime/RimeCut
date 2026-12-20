type ProjectLoadingProgressListener = (message: string) => void;

const listeners = new Set<ProjectLoadingProgressListener>();
let latestMessage: string | null = null;

export function formatLoadingItemLabel(
	name: string | undefined,
	fallback = "item",
): string {
	if (!name) return fallback;
	const trimmed = name.trim();
	if (trimmed.length === 0) return fallback;
	const base = trimmed.split(/[/\\]/).pop()?.trim();
	return base && base.length > 0 ? base : trimmed;
}

export function reportProjectLoadingProgress(message: string): void {
	const normalized = message.trim();
	if (normalized.length === 0 || normalized === latestMessage) return;
	latestMessage = normalized;
	for (const listener of listeners) {
		try {
			listener(normalized);
		} catch {
			// Progress sinks must never interrupt project loading.
		}
	}
}

export function getLatestProjectLoadingProgress(): string | null {
	return latestMessage;
}

export function resetProjectLoadingProgress(): void {
	latestMessage = null;
}

export function subscribeProjectLoadingProgress(
	listener: ProjectLoadingProgressListener,
): () => void {
	listeners.add(listener);
	if (latestMessage !== null) {
		try {
			listener(latestMessage);
		} catch {
			// Progress sinks must never interrupt project loading.
		}
	}
	return () => {
		listeners.delete(listener);
	};
}

export async function mapWithConcurrency<T, R>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T, index: number) => Promise<R>,
	options?: { readonly isCancelled?: () => boolean },
): Promise<R[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(items.length, Math.floor(concurrency)));
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	let hasError = false;
	let firstError: unknown;

	const run = async (): Promise<void> => {
		while (!hasError && !options?.isCancelled?.()) {
			const index = nextIndex++;
			if (index >= items.length) return;
			try {
				results[index] = await worker(items[index], index);
			} catch (error) {
				if (!hasError) {
					hasError = true;
					firstError = error;
				}
				return;
			}
		}
	};

	await Promise.all(Array.from({ length: limit }, () => run()));
	if (hasError) throw firstError;
	return results;
}
