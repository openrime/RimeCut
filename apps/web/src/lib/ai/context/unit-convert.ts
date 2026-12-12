import { TICKS_PER_SECOND, type MediaTime } from "@/lib/wasm";

export function secondsToTicks(seconds: number): MediaTime {
	return Math.round(seconds * TICKS_PER_SECOND) as MediaTime;
}

export function ticksToSeconds(ticks: number): number {
	return Math.round((ticks / TICKS_PER_SECOND) * 10000) / 10000;
}
