import type { MediaAsset } from "@/lib/media/types";
import type { VideoCacheSource } from "../../services/video-cache/service";
import { invalidateGaugeChannels } from "@/lib/gauge/data-service";

/**
 * Timeline instance entry derived from a session snapshot's authored video
 * inventory. `instanceKey` is the Rust scene-frame occurrence id
 * (`main/<track>/<element>`, nested template occurrences prefixed by their
 * parent), so split or overlapping clips referencing one media asset get
 * independent decoder pipelines inside the worker.
 */
export interface WorkerTimelineInstance {
	mediaId: string;
	instanceKey: string;
}

export class WorkerMediaSource implements VideoCacheSource {
	// Worker/export contexts register assets, not editor timeline element ids.
	// Instance-scoped render requests resolve against instance entries synced
	// from the latest session snapshot (`syncTimelineInstances`); asset-level
	// entries remain for paths that address the whole asset (warmUp, export).
	private readonly assets = new Map<string, MediaAsset>();
	private readonly instances = new Map<string, WorkerTimelineInstance>();
	private readonly retainedScopes = new Map<
		string,
		Map<string, WorkerTimelineInstance>
	>();
	private readonly listeners = new Set<() => void>();

	set(asset: MediaAsset): void {
		invalidateGaugeChannels(asset.id);
		this.assets.set(asset.id, asset);
		this.notify();
	}

	delete(mediaId: string): void {
		if (!this.assets.delete(mediaId)) return;
		invalidateGaugeChannels(mediaId);
		for (const [key, instance] of this.instances) {
			if (instance.mediaId === mediaId) this.instances.delete(key);
		}
		for (const [scopeId, scoped] of this.retainedScopes) {
			for (const [key, instance] of scoped) {
				if (instance.mediaId === mediaId) scoped.delete(key);
			}
			if (scoped.size === 0) this.retainedScopes.delete(scopeId);
		}
		this.notify();
	}

	get(mediaId: string): MediaAsset | undefined {
		return this.assets.get(mediaId);
	}

	getWebSdrColorSpace(mediaId: string): VideoColorSpaceInit | undefined {
		return this.assets.get(mediaId)?.decodeStrategy?.webSdrColorSpace;
	}

	values(): IterableIterator<MediaAsset> {
		return this.assets.values();
	}

	/**
	 * Replace the snapshot-derived instance set. Entries whose media asset has
	 * not been opened yet are ignored — they have no pipeline to build until
	 * openMedia registers the asset.
	 */
	syncTimelineInstances(entries: readonly WorkerTimelineInstance[]): void {
		const next = new Map<string, WorkerTimelineInstance>();
		for (const entry of entries) {
			if (!this.assets.has(entry.mediaId)) continue;
			next.set(`${entry.mediaId}::${entry.instanceKey}`, entry);
		}
		if (
			next.size === this.instances.size &&
			[...next.keys()].every((key) => this.instances.has(key))
		) {
			return;
		}
		this.instances.clear();
		for (const [key, entry] of next) this.instances.set(key, entry);
		this.notify();
	}

	/**
	 * Additively retain authored video occurrences for an isolated job (such as
	 * exporting a sub-scene or non-active scene) without evicting the active
	 * preview scene's pipelines. Calling the returned function releases only
	 * this scope's retained occurrences.
	 */
	retainTimelineInstances(
		scopeId: string,
		entries: readonly WorkerTimelineInstance[],
	): () => void {
		const scoped = new Map<string, WorkerTimelineInstance>();
		for (const entry of entries) {
			if (!this.assets.has(entry.mediaId)) continue;
			scoped.set(`${entry.mediaId}::${entry.instanceKey}`, entry);
		}
		const previous = this.retainedScopes.get(scopeId);
		const unchanged =
			previous !== undefined &&
			previous.size === scoped.size &&
			[...scoped.keys()].every((key) => previous.has(key));
		if (scoped.size > 0) {
			this.retainedScopes.set(scopeId, scoped);
		} else {
			this.retainedScopes.delete(scopeId);
		}
		if (!unchanged && (scoped.size > 0 || previous !== undefined)) {
			this.notify();
		}
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (this.retainedScopes.get(scopeId) !== scoped) return;
			this.retainedScopes.delete(scopeId);
			this.notify();
		};
	}

	getTimelineVideos(): Array<{
		mediaId: string;
		source: MediaAsset["source"];
		instanceKey?: string;
	}> {
		if (this.instances.size > 0 || this.retainedScopes.size > 0) {
			const merged = new Map<string, WorkerTimelineInstance>(this.instances);
			for (const scoped of this.retainedScopes.values()) {
				for (const [key, entry] of scoped) {
					merged.set(key, entry);
				}
			}
			const entries: Array<{
				mediaId: string;
				source: MediaAsset["source"];
				instanceKey: string;
			}> = [];
			for (const entry of merged.values()) {
				const asset = this.assets.get(entry.mediaId);
				if (asset === undefined) continue;
				entries.push({
					mediaId: entry.mediaId,
					source: asset.source,
					instanceKey: entry.instanceKey,
				});
			}
			return entries;
		}
		return [...this.assets.values()]
			.filter((asset) => asset.type === "video")
			.map((asset) => ({ mediaId: asset.id, source: asset.source }));
	}

	subscribe(cb: () => void): () => void {
		this.listeners.add(cb);
		return () => {
			this.listeners.delete(cb);
		};
	}

	private notify(): void {
		for (const listener of this.listeners) listener();
	}
}
