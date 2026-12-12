import type { Bookmark } from "@/lib/timeline";
import type { SnapPoint } from "@/lib/timeline/snap-utils";
import type { MediaTime } from "@/lib/wasm";

export function getBookmarkSnapPoints({
	bookmarks,
	excludeBookmarkTime,
}: {
	bookmarks: Bookmark[];
	excludeBookmarkTime?: MediaTime;
}): SnapPoint[] {
	return bookmarks.flatMap((bookmark) => {
		if (excludeBookmarkTime != null && bookmark.time === excludeBookmarkTime) {
			return [];
		}
		return [{ time: bookmark.time, type: "bookmark" as const }];
	});
}
