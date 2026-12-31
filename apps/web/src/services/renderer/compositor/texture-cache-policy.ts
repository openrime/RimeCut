/**
 * Monotonic prefix allocator for one-shot independent frame renders
 * (snapshots, covers, inspector captures) shared by Web and Native compositors.
 */
export class IndependentNamespaceAllocator {
	private nextId = 0;

	nextTemporaryPrefix(): string {
		return `__independent:${++this.nextId}:`;
	}

	reset(): void {
		this.nextId = 0;
	}
}

/**
 * Collect texture IDs currently owned by a compositor that are absent from the
 * incoming texture set and not explicitly retained (for example persistent
 * independent namespaces or promoted prefetch slots).
 */
export function collectStaleTextureIds(
	existingIds: Iterable<string>,
	nextIds: ReadonlySet<string>,
	shouldRetain?: (id: string) => boolean,
): string[] {
	const stale: string[] = [];
	for (const id of existingIds) {
		if (nextIds.has(id)) continue;
		if (shouldRetain?.(id)) continue;
		stale.push(id);
	}
	return stale;
}

export function isLut3dCacheHit(
	previousContentHash: string | undefined,
	nextContentHash: string,
): boolean {
	return (
		previousContentHash !== undefined && previousContentHash === nextContentHash
	);
}

export function isContentHashTextureCacheHit(
	previous:
		| {
				readonly contentHash: string;
				readonly width: number;
				readonly height: number;
		  }
		| undefined,
	next: {
		readonly contentHash: string | undefined;
		readonly width: number;
		readonly height: number;
	},
): boolean {
	return (
		previous !== undefined &&
		next.contentHash !== undefined &&
		next.contentHash.length > 0 &&
		previous.contentHash === next.contentHash &&
		previous.width === next.width &&
		previous.height === next.height
	);
}

export function isSourceIdentityTextureCacheHit(
	previous:
		| {
				readonly source: unknown;
				readonly width: number;
				readonly height: number;
				readonly contentHash?: string;
		  }
		| undefined,
	next: {
		readonly source: unknown;
		readonly width: number;
		readonly height: number;
		readonly contentHash?: string;
	},
): boolean {
	return (
		previous !== undefined &&
		previous.source === next.source &&
		previous.width === next.width &&
		previous.height === next.height &&
		previous.contentHash === next.contentHash
	);
}
