import type { MediaSource } from "@rimecut/api";

export type PanoramicProjection = "equirectangular" | "fisheye";

export interface PanoramicMetadata {
	projection: PanoramicProjection;
	needsStitching?: boolean;
	sourceDevice?: string;
	trackCount?: number;
	ambisonic?: boolean;
}
export function getMediaSourceFileName(
	source: MediaSource,
): string | undefined {
	switch (source.kind) {
		case "file":
			return source.file.name;
		case "native-path":
		case "app-container-path":
			return source.path.split(/[\\/]/).pop();
		case "content-uri":
			return source.uri.split(/[\\/]/).pop()?.split(/[?#]/, 1)[0];
		default: {
			const exhaustive: never = source;
			return exhaustive;
		}
	}
}

const PANORAMIC_EXTENSIONS: Record<
	string,
	{ device: string; projection: PanoramicProjection }
> = {
	".insv": { device: "insta360", projection: "fisheye" },
	".osv": { device: "dji", projection: "fisheye" },
	".360": { device: "gopro", projection: "fisheye" },
};

const EQUIRECT_RATIO = 2.0;
const RATIO_TOLERANCE = 0.1;

export function detectPanoramic(
	width: number,
	height: number,
	fileName?: string,
): PanoramicMetadata | undefined {
	if (fileName) {
		const ext = fileName.slice(fileName.lastIndexOf(".")).toLowerCase();
		const match = PANORAMIC_EXTENSIONS[ext];
		if (match) {
			return {
				projection: match.projection,
				needsStitching: true,
				sourceDevice: match.device,
				trackCount: 2,
			};
		}
	}

	if (width > 0 && height > 0) {
		const ratio = width / height;
		if (Math.abs(ratio - EQUIRECT_RATIO) < RATIO_TOLERANCE) {
			return { projection: "equirectangular" };
		}
	}

	return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Recover complete metadata for assets imported before source variants were explicit. */
export function resolvePanoramicMetadata(
	metadata: Readonly<Record<string, unknown>>,
): PanoramicMetadata | undefined {
	const stored = isRecord(metadata.panoramic) ? metadata.panoramic : undefined;
	if (
		stored?.projection === "equirectangular" ||
		(stored?.projection === "fisheye" &&
			typeof stored.needsStitching === "boolean")
	) {
		return stored as unknown as PanoramicMetadata;
	}

	const detected = detectPanoramic(
		typeof metadata.width === "number" ? metadata.width : 0,
		typeof metadata.height === "number" ? metadata.height : 0,
		typeof metadata.name === "string" ? metadata.name : undefined,
	);
	if (detected) return detected;
	if (!stored) return undefined;
	const sourceDevice =
		typeof stored.sourceDevice === "string" && stored.sourceDevice.length > 0
			? stored.sourceDevice
			: undefined;
	const projection =
		stored.projection ??
		stored.type ??
		(sourceDevice || stored.needsStitching === true ? "fisheye" : undefined);
	if (projection !== "fisheye" && projection !== "equirectangular") {
		return undefined;
	}
	return {
		projection,
		needsStitching:
			typeof stored.needsStitching === "boolean"
				? stored.needsStitching
				: projection === "fisheye",
		...(sourceDevice ? { sourceDevice } : {}),
		...(typeof stored.trackCount === "number"
			? { trackCount: stored.trackCount }
			: {}),
		...(stored.ambisonic === true ? { ambisonic: true } : {}),
	};
}
