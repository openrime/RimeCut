import type { MediaAsset } from "@/lib/media/types";
import type {
	WorkerGyroRuntime,
	WorkerPanoramaFrameRuntime,
} from "./worker-frame-evaluator";

export interface WorkerExportFrameRuntimes {
	readonly gyroRuntime?: WorkerGyroRuntime;
	readonly panoramaRuntime?: WorkerPanoramaFrameRuntime;
}
let mediaAssets: readonly MediaAsset[] = [];
let frameRuntimes: WorkerExportFrameRuntimes = {};

export function setWorkerExportFrameRuntimes(
	runtimes: WorkerExportFrameRuntimes,
): void {
	frameRuntimes = runtimes;
}
export function setWorkerExportMediaAssets(
	assets: readonly MediaAsset[],
): void {
	mediaAssets = assets;
}
export function getWorkerExportContext() {
	return { mediaAssets: [...mediaAssets], frameRuntimes };
}
