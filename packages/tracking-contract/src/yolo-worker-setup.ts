/**
 * DI seam: the Web host wires a Worker-backed YOLO tracker provider factory
 * once at startup. The YOLO capability module resolves it without importing
 * Worker or app-layer code.
 */

import type { TrackerProvider } from "./contracts";

export interface YoloWorkerTrackerProviderFactory {
	create(): TrackerProvider;
}

let workerFactory: YoloWorkerTrackerProviderFactory | null = null;

export function setYoloWorkerTrackerProviderFactory(
	factory: YoloWorkerTrackerProviderFactory | null,
): void {
	workerFactory = factory;
}

export function getYoloWorkerTrackerProviderFactory(): YoloWorkerTrackerProviderFactory | null {
	return workerFactory;
}
