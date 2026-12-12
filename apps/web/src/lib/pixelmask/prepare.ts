import type { SceneTracks } from "@/lib/timeline";
import { loadPixelMaskAsset } from "./assets";

/** Restore pixel resources outside the render loop; export callers require all assets. */
export async function preparePixelMaskAssets({
	projectId,
	tracks,
	strict = false,
}: {
	projectId: string;
	tracks: SceneTracks;
	strict?: boolean;
}): Promise<void> {
	const ids = new Set<string>();
	for (const track of [tracks.main, ...tracks.overlay]) {
		for (const element of track.elements) {
			if (!("masks" in element)) continue;
			for (const mask of element.masks ?? [])
				if (mask.type === "pixelmask") ids.add(mask.params.matteId);
		}
	}
	await Promise.all(
		[...ids].map(async (matteId) => {
			try {
				if (!matteId || !(await loadPixelMaskAsset({ projectId, matteId })))
					throw new Error(`Pixel mask resource is missing: ${matteId}`);
			} catch (error) {
				if (strict) throw error;
				console.error("Pixel mask could not be restored", error);
			}
		}),
	);
}
