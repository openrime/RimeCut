import type { Mask } from "./types";

export function appendMask(
	existing: readonly Mask[] | undefined,
	next: Mask,
): Mask[] {
	return [...(existing ?? []), next];
}
