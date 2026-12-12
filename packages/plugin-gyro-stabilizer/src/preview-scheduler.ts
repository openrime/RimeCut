export interface LatestPreviewScheduler {
	schedule(value: number): void;
	flush(): void;
	cancel(): void;
}

const PREVIEW_DEBOUNCE_MS = 80;

export function createLatestPreviewScheduler(
	onPreview: (value: number) => void,
	scheduleFrame: (callback: () => void) => number = (callback) =>
		window.setTimeout(callback, PREVIEW_DEBOUNCE_MS),
	cancelFrame: (id: number) => void = (id) => window.clearTimeout(id),
): LatestPreviewScheduler {
	let frameId: number | null = null;
	let pendingValue: number | null = null;
	let generation = 0;

	const flush = () => {
		generation++;
		if (frameId !== null) {
			cancelFrame(frameId);
			frameId = null;
		}
		const value = pendingValue;
		pendingValue = null;
		if (value !== null) onPreview(value);
	};

	return {
		schedule(value) {
			pendingValue = value;
			if (frameId !== null) cancelFrame(frameId);
			const token = ++generation;
			frameId = scheduleFrame(() => {
				if (token !== generation) return;
				frameId = null;
				const next = pendingValue;
				pendingValue = null;
				if (next !== null) onPreview(next);
			});
		},
		flush,
		cancel() {
			generation++;
			if (frameId !== null) {
				cancelFrame(frameId);
				frameId = null;
			}
			pendingValue = null;
		},
	};
}
