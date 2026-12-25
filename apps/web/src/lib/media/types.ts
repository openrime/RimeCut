import type { MediaSource } from "@rimecut/api";
import type { MediaAssetData } from "@/services/storage/types";

export type MediaType = "image" | "video" | "audio";

export interface MediaAsset extends Omit<MediaAssetData, "source"> {
	source: MediaSource;
	/** Display URL only; source identity is always carried by `source`. */
	url?: string;
	/**
	 * Explicitly surfaced from the index signature so structural type
	 * matching (e.g. `Pick<MediaAsset, "hasAudio">`, `Pick<MediaAsset, "type" | "fps">`)
	 * works correctly.
	 */
	type: MediaType;
	videoCodec?: string;
	fps?: number;
	hasAudio?: boolean;
}
