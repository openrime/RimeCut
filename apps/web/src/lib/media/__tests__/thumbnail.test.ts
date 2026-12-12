import { expect, test } from "bun:test";
import { getAssetThumbnailUrl } from "../thumbnail";

test("thumbnail consumers only fall back to the original URL for images", () => {
	const url = "http://asset.localhost/original";
	const thumbnailUrl = "data:image/jpeg;base64,cover";

	expect(getAssetThumbnailUrl({ type: "video", url })).toBeUndefined();
	expect(getAssetThumbnailUrl({ type: "video", url, thumbnailUrl })).toBe(
		thumbnailUrl,
	);
	expect(getAssetThumbnailUrl({ type: "image", url })).toBe(url);
	expect(getAssetThumbnailUrl({ type: "image", url, thumbnailUrl })).toBe(
		thumbnailUrl,
	);
});
