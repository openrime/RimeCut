import type {
	FrameDescriptor,
	TextureUploadDescriptor,
} from "./compositor/types";

/** Temporal/effect providers retain their prepare/present history barrier. */
export function canOverlapNativePreviewDelivery(
	frame: FrameDescriptor,
	textures: readonly TextureUploadDescriptor[],
): boolean {
	return (
		textures.length > 0 &&
		textures.every(
			(texture) =>
				texture.kind === "native-texture" &&
				Number.isFinite(texture.sourceTimestampSeconds),
		) &&
		frame.items.length === 1 &&
		frame.items.every(
			(item) =>
				item.type === "layer" &&
				!item.masks?.length &&
				!item.globe &&
				!item.motion &&
				!item.preTransformPasses?.length &&
				item.effectPassGroups.every((group) => group.length === 0),
		)
	);
}

interface PreviewRenderLease {
	readonly generation: number;
}

/** Serializes one renderer while allowing its surface identity to change. */
export class PreviewRenderGate {
	private currentGeneration = 0;
	private pending: PreviewRenderLease | null = null;
	private readonly deliveries = new Set<PreviewRenderLease>();

	get generation(): number {
		return this.currentGeneration;
	}

	begin(capacity = 1): PreviewRenderLease | null {
		if (this.pending || this.deliveries.size >= capacity) return null;
		const lease = { generation: this.currentGeneration };
		this.pending = lease;
		this.deliveries.add(lease);
		return lease;
	}

	/** Retain the delivery slot while allowing another serialized preparation. */
	handoff(lease: PreviewRenderLease): void {
		if (this.pending === lease && lease.generation === this.currentGeneration)
			this.pending = null;
	}

	invalidate(): void {
		this.currentGeneration++;
	}

	/** A replacement renderer may start before the retired renderer drains. */
	reset(): void {
		this.invalidate();
		this.pending = null;
		this.deliveries.clear();
	}

	release(lease: PreviewRenderLease): void {
		this.deliveries.delete(lease);
		// Surface invalidation cancels presentation, not ownership of the task.
		// Only that task may drain its slot, even after its generation is stale.
		if (this.pending === lease) this.pending = null;
	}
}
