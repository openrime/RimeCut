import type { TCanvasSize } from "@/lib/project/types";

export const DEFAULT_CANVAS_PRESETS: TCanvasSize[] = [
	{ width: 1920, height: 1080 },
	{ width: 1920, height: 960 }, // 2:1 equirectangular (ERP / 360°)
	{ width: 1080, height: 1920 },
	{ width: 1080, height: 1080 },
	{ width: 1080, height: 1440 },
	{ width: 1440, height: 1080 },
];

export const DEFAULT_CANVAS_SIZE: TCanvasSize = { width: 1920, height: 1080 };

export function canvasSizeForAspectRatio(ratio: string): TCanvasSize {
	switch (ratio) {
		case "9:16":
			return { width: 1080, height: 1920 };
		case "1:1":
			return { width: 1080, height: 1080 };
		case "3:4":
			return { width: 1080, height: 1440 };
		case "4:5":
			return { width: 1080, height: 1350 };
		default:
			return { width: 1920, height: 1080 };
	}
}
