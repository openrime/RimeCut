import { collectSceneVideoInstancesJson } from "rimecut-wasm";
import type { TScene } from "@/lib/timeline/types";

/**
 * One authored video source occurrence. `instanceKey` is the Rust scene-frame
 * owner's qualified occurrence id (`main/<track>/<element>`, nested template
 * occurrences prefixed with their parent), so duplicate element ids across
 * clips, tracks or template occurrences never share a decode pipeline.
 * `trackId`/`elementId`/`parentOccurrenceId` are the raw authorship the key
 * was derived from.
 */
export interface SceneVideoInstance {
	readonly mediaId: string;
	readonly instanceKey: string;
	/** Enclosing template clip occurrence; empty for root-scene instances. */
	readonly parentOccurrenceId: string;
	readonly trackId: string;
	readonly elementId: string;
}

type SceneVideoInventoryFailure = {
	readonly error: { readonly code: string; readonly message: string };
};

/**
 * Snapshot documents are immutable: a scene's `tracks` object identity only
 * changes when its authorship changes, so inventory results are cached by it.
 */
const inventoryByTracks = new WeakMap<
	TScene["tracks"],
	readonly SceneVideoInstance[]
>();

/**
 * Inventory every authored video source of a scene in the Worker/main thread.
 * Rust owns the traversal (overrides, `__main_media__` injection, escaping and
 * tick-independent authorship), so hosts only map `mediaId` to a real asset.
 */
export function collectSceneVideoInstances(
	scene: TScene,
): readonly SceneVideoInstance[] {
	const cached = inventoryByTracks.get(scene.tracks);
	if (cached) return cached;
	const decoded = JSON.parse(
		collectSceneVideoInstancesJson(JSON.stringify(scene)),
	) as SceneVideoInstance[] | SceneVideoInventoryFailure;
	if (!Array.isArray(decoded)) {
		throw new Error(
			`Rust scene video inventory failed (${decoded.error.code}): ${decoded.error.message}`,
		);
	}
	inventoryByTracks.set(scene.tracks, decoded);
	return decoded;
}

/**
 * Qualified decoder key for a root-scene video element. Nested template
 * instances answer with their parent occurrence, so callers that only know a
 * raw element id must use the exact authored track and stay at the root.
 */
export function getSceneVideoInstanceKey(
	scene: TScene,
	trackId: string,
	elementId: string,
): string | undefined {
	return collectSceneVideoInstances(scene).find(
		(instance) =>
			instance.parentOccurrenceId === "" &&
			instance.trackId === trackId &&
			instance.elementId === elementId,
	)?.instanceKey;
}
