export interface LatestPreviewScheduler {
	schedule(value: number): void;
	flush(): void;
	cancel(): void;
}

export function createLatestPreviewScheduler(
	onPreview: (value: number) => void,
	scheduleFrame: (callback: () => void) => number = (callback) =>
		window.requestAnimationFrame(callback),
	cancelFrame: (id: number) => void = (id) => window.cancelAnimationFrame(id),
	restartOnInput = false,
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
			if (frameId !== null) {
				if (!restartOnInput) return;
				cancelFrame(frameId);
			}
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
