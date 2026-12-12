import type { MediaAsset } from "@/lib/media/types";

export function isEligiblePanoramaVideo({
	element,
	mediaAsset,
}: {
	element: {
		type: string;
		params?: Record<string, unknown>;
		movements?: unknown[];
	};
	mediaAsset?: MediaAsset | null;
}): boolean {
	if (element.type !== "video") return false;

	if (element.movements && element.movements.length > 0) {
		return true;
	}

	if (element.params) {
		for (const key of Object.keys(element.params)) {
			if (key.startsWith("panorama.")) {
				return true;
			}
		}
	}

	if (mediaAsset?.panoramic) {
		const proj = mediaAsset.panoramic.projection;
		if (proj === "equirectangular" || proj === "fisheye") {
			return true;
		}
	}

	return false;
}
