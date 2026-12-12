import type { SnapPoint } from "@/lib/timeline/snap-utils";
import type { MediaTime } from "@/lib/wasm";

export function getPlayheadSnapPoints({
	playheadTime,
}: {
	playheadTime: MediaTime;
}): SnapPoint[] {
	return [{ time: playheadTime, type: "playhead" }];
}
