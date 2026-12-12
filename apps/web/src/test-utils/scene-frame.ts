import { afterEach } from "bun:test";
import type {
	ProjectDocument,
	SessionRenderRequest,
} from "@rimecut/api/headless";
import type { MediaAsset } from "@/lib/media/types";
import {
	evaluateWorkerFrame,
	type WorkerGyroRuntime,
	type WorkerPanoramaFrameRuntime,
	type WorkerPanoramaPreviewOverrides,
	type WorkerPreviewElementPatch,
} from "@/lib/headless/worker-frame-evaluator";
import { HostSceneResources } from "@/services/renderer/scene-frame-host";
import { HostTextureRasterizer } from "@/services/renderer/scene-rasterizer";

const ownedResources = new Set<{
	resources: HostSceneResources;
	rasterizer: HostTextureRasterizer;
}>();

afterEach(() => {
	for (const { resources, rasterizer } of ownedResources) {
		resources.dispose();
		rasterizer.free();
	}
	ownedResources.clear();
});

/** Real Rust evaluation with a fresh, explicitly disposed host per test render. */
export function evaluateTestWorkerFrame(
	document: ProjectDocument,
	request: SessionRenderRequest & {
		readonly previewElementPatches?: readonly WorkerPreviewElementPatch[];
	},
	mediaAssets: readonly MediaAsset[],
	gyroRuntime?: WorkerGyroRuntime,
	panoramaRuntime?: WorkerPanoramaFrameRuntime,
	panoramaPreviewOverrides: WorkerPanoramaPreviewOverrides = [],
) {
	const resources = new HostSceneResources();
	const rasterizer = new HostTextureRasterizer();
	ownedResources.add({ resources, rasterizer });
	return evaluateWorkerFrame(document, request, mediaAssets, {
		resources,
		rasterizer,
		gyroRuntime,
		panoramaRuntime,
		panoramaPreviewOverrides,
	});
}
