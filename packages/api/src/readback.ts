/**
 * A pass readback delivered by the shared render program protocol.
 *
 * Bytes are already compacted to the caller-declared span: the host applies
 * `bytesPerRow` for texture sources and `offset`/`size` for buffer sources, so
 * no plane/padding/extra layout is implied.
 */
export interface FrameReadback {
	/** Provider-chosen key from the pass `readback.id`. */
	readonly id: string;
	readonly bytes: Uint8Array;
	/** Host submission index that produced these bytes. */
	readonly frameIndex: number;
	readonly width?: number;
	readonly height?: number;
}
