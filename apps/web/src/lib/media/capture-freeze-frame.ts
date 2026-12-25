import type { MediaAsset } from "@/lib/media/types";
import type { VideoElement } from "@/lib/timeline/types";
import type { TCanvasSize } from "@/lib/project/types";
import { TICKS_PER_SECOND, type MediaTime } from "@/lib/wasm";
import {
	readPanoramaFromParams,
	resolvePanoramicMetadata,
} from "@rimecut/plugin-panorama/runtime";
import { getRendererVideoCache } from "@/services/renderer/video-cache-resolver";
import {
	buildScene,
	type BuildSceneParams,
} from "@/services/renderer/scene-builder";
import { CanvasRenderer } from "@/services/renderer/canvas-renderer";
import { resolveSceneFrameMetadata } from "@/services/renderer/scene-frame-adapter";
import { compositorHost } from "@/services/renderer/compositor/compositor-host";

/** Render one selected clip using the video export frame path, without encoding a video. */
export async function captureFreezeFrame({
	element,
	projectId,
	trackId,
	asset,
	time,
	canvasSize,
	panoramaPreviewOverrides,
}: {
	element: VideoElement;
	projectId: string;
	trackId: string;
	asset: MediaAsset;
	time: MediaTime;
	canvasSize: TCanvasSize;
	panoramaPreviewOverrides?: BuildSceneParams["panoramaPreviewOverrides"];
}): Promise<Blob> {
	if (
		!Number.isSafeInteger(canvasSize.width) ||
		!Number.isSafeInteger(canvasSize.height) ||
		canvasSize.width <= 0 ||
		canvasSize.height <= 0
	) {
		throw new Error("Invalid full-resolution freeze-frame dimensions");
	}
	const panoramic = !!resolvePanoramicMetadata(asset);
	let width = panoramic ? 3840 : canvasSize.width;
	let height = panoramic
		? Math.max(1, Math.round((width * canvasSize.height) / canvasSize.width))
		: canvasSize.height;
	const tracks = {
		main: {
			id: trackId,
			name: "Freeze source",
			type: "video" as const,
			muted: true,
			hidden: false,
			elements: [{ ...element, hidden: false }],
		},
		overlay: [],
		audio: [],
	};
	const metadata = resolveSceneFrameMetadata({
		payload: { tracks },
		time,
		width: canvasSize.width,
		height: canvasSize.height,
	});
	const entry = metadata.entries.find(
		(item) => item.trackId === trackId && item.elementId === element.id,
	);
	if (!entry || entry.sourceTime === undefined)
		throw new Error(
			"The selected video is not active at the freeze-frame tick",
		);
	const mode = readPanoramaFromParams({
		params: entry.params,
		isPanoramic: panoramic,
		allowOutOfDomainSphere: true,
	})?.mode;
	if (!panoramic || mode === "erp") {
		const cache = getRendererVideoCache();
		const source = await cache.getFrameAt({
			mediaId: asset.id,
			source: asset.source,
			time: entry.sourceTime / TICKS_PER_SECOND,
			instanceKey: entry.occurrenceId,
		});
		if (
			!source ||
			!Number.isSafeInteger(source.width) ||
			!Number.isSafeInteger(source.height) ||
			source.width <= 0 ||
			source.height <= 0
		) {
			throw new Error("Cannot determine native freeze-frame dimensions");
		}
		width =
			source.width *
			(mode === "erp" && cache.hasSecondaryTrack(asset.id, entry.occurrenceId)
				? 2
				: 1);
		height = source.height;
	}
	const outputSize = { width, height };
	const node = buildScene({
		tracks,
		mediaAssets: [asset],
		duration: element.startTime + element.duration,
		canvasSize: outputSize,
		background: { type: "color", color: "transparent" },
		projectId,
		panoramaPreviewOverrides,
	});
	const renderer = new CanvasRenderer({
		width,
		height,
		fps: { numerator: 30, denominator: 1 },
	});
	renderer.positionScale = width / canvasSize.width;
	await compositorHost.beginExport(outputSize);
	try {
		const prepared = await renderer.prepareAsync({ node, time });
		const { frame, textures } = prepared;
		try {
			if (frame.items.length !== 1 || frame.items[0].type !== "layer")
				throw new Error(
					"Could not resolve the selected video frame for export",
				);
			if (panoramic && !frame.items[0].preTransformPasses?.length) {
				throw new Error("The panorama rendering pipeline is unavailable");
			}
			frame.clear.color = [0, 0, 0, 0];
			const lease = await compositorHost.renderExportFrame(frame, textures);
			try {
				if (lease.canvas.width !== width || lease.canvas.height !== height)
					throw new Error(
						"Export returned an incomplete-resolution freeze frame",
					);
				const canvas = document.createElement("canvas");
				canvas.width = width;
				canvas.height = height;
				const context = canvas.getContext("2d");
				if (!context)
					throw new Error("Cannot encode the exported freeze frame");
				context.drawImage(lease.canvas, 0, 0);
				return await new Promise<Blob>((resolve, reject) => {
					canvas.toBlob(
						(blob) =>
							blob ? resolve(blob) : reject(new Error("PNG encoding failed")),
						"image/png",
					);
				});
			} finally {
				lease.release();
			}
		} finally {
			prepared.release();
		}
	} finally {
		compositorHost.endExport();
		renderer.dispose();
	}
}
