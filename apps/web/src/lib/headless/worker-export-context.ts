import { sourceOwnerOfInstanceKey } from "@rimecut/api/plugin";
import type { VideoCache } from "../../services/video-cache/service";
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

type PairReader = Pick<VideoCache, "getDualFrameAtSync">;
const exportPairs = new Map<string, PairReader>();

// The same lookup is used by both async stitch preparation and pass assembly.
// Keep it alive through the last GPU frame, even if the preview seeks meanwhile.
export function bindExportPairs(owner: string, reader: PairReader) {
	if (!owner || exportPairs.has(owner)) throw new Error("Invalid export owner");
	exportPairs.set(owner, reader);
	return () => {
		if (exportPairs.get(owner) === reader) exportPairs.delete(owner);
	};
}

export function pairReader(
	instanceKey: string | undefined,
	preview: PairReader,
) {
	const owner = instanceKey && sourceOwnerOfInstanceKey(instanceKey);
	return (owner && exportPairs.get(owner)) || preview;
}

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
