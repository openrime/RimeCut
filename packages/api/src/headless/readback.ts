/**
 * Pixel readback contract — `runtime.frame.readback/v1`
 * (docs/rimecut-refactor.md §14.3.5 IPC constraint).
 *
 * WHY THIS MODULE EXISTS
 * `OpaqueFrameHandle` carries GPU-owned frame metadata across the
 * headless boundary. Consumers that legitimately need pixel bytes
 * (thumbnail sampler, panorama stitch preview, waveform generator,
 * regression fixtures) go through this capability instead of
 * inflating a JSON frame — pixel matrices NEVER cross `invoke`,
 * `postMessage` or `structuredClone`.
 *
 * WIRE MODEL
 * A readback request returns a `SharedFrameBuffer` descriptor
 * that names an OS-level shared memory region (`posix-shm`,
 * `windows-file-mapping`) or an in-process handle
 * (`webgpu-buffer`, `in-process-arraybuffer`). The reader maps the
 * region on its own side using the transport descriptor; the
 * transport descriptor itself is a small JSON object (typically
 * under 512 bytes) so it fits inside the Tauri IPC quota by
 * design. When the reader is done it calls `release()` on the
 * buffer so the host reclaims the shared region.
 *
 * OWNERSHIP + LIFETIME
 * `SharedFrameBuffer` is owned by the provider. Callers MUST call
 * `release()` on the returned buffer before their session
 * transitions out of `ready`, otherwise the session logs a leak
 * warning and the shared region survives until session dispose.
 * The buffer is single-consumer: providers do not multiplex a
 * shared region across simultaneous readers.
 */
import type { OpaqueFrameHandle } from "./portable-media";

export const READBACK_CAPABILITY_ID = "runtime.frame.readback/v1" as const;

/** Supported readback pixel formats. Providers advertise which subset they can emit through `ReadbackProvider.capabilities()`. */
export const READBACK_PIXEL_FORMATS = [
	"rgba8unorm",
	"bgra8unorm",
	"rgba16float",
	"rgba32float",
	"nv12",
	"yuv420p",
	"y8",
] as const;

export type ReadbackPixelFormat = (typeof READBACK_PIXEL_FORMATS)[number];

export interface ReadbackProviderCapabilities {
	readonly protocolVersion: 1;
	/** Formats the provider can materialise from any incoming frame. */
	readonly formats: readonly ReadbackPixelFormat[];
	/**
	 * Transport kinds the provider can hand back. A provider MUST
	 * advertise at least one transport; consumers pick the first
	 * kind they know how to map on their own side.
	 */
	readonly transports: readonly SharedMemoryTransportKind[];
	/**
	 * Hard limit on bytes any single `request` may return. Callers
	 * that want a larger region ask for a downscaled crop; the
	 * provider rejects oversize requests with `readback-rejected`.
	 */
	readonly maxBytesPerRequest: number;
}

export interface ReadbackRequest {
	/** GPU frame handle previously handed out by the session. */
	readonly handle: OpaqueFrameHandle;
	/** Format the caller wants. Must be one of provider.formats. */
	readonly format: ReadbackPixelFormat;
	/**
	 * Optional integer sub-rect in frame coordinates. `undefined`
	 * means "whole frame". Coordinates outside the frame are
	 * rejected with `readback-rejected`.
	 */
	readonly crop?: {
		readonly x: number;
		readonly y: number;
		readonly width: number;
		readonly height: number;
	};
	/**
	 * Optional row-alignment in bytes for tightly-packed
	 * consumers. Providers round `strideBytes` up to this multiple.
	 * Default is the natural stride for `format`.
	 */
	readonly rowAlignment?: number;
}

export type SharedMemoryTransportKind =
	| "posix-shm"
	| "windows-file-mapping"
	| "webgpu-buffer"
	| "in-process-arraybuffer";

/** Descriptor the consumer uses to map the shared region on its own side. */
export type SharedMemoryTransport =
	| {
			readonly kind: "posix-shm";
			/** `/rimecut-frame-{n}` name for `shm_open`. */
			readonly name: string;
			readonly offset: number;
	  }
	| {
			readonly kind: "windows-file-mapping";
			/**
			 * Opaque handle id the host resolves back to a Windows
			 * `HANDLE` (never the raw HANDLE integer, which is
			 * process-scoped and useless in JS).
			 */
			readonly handleId: string;
			readonly offset: number;
	  }
	| {
			readonly kind: "webgpu-buffer";
			/** Opaque key resolved via a per-Worker WebGPU buffer registry. */
			readonly bufferKey: string;
	  }
	| {
			readonly kind: "in-process-arraybuffer";
			/** Opaque key resolved via an in-process `Uint8Array` registry. */
			readonly bufferKey: string;
	  };

export interface SharedFrameBuffer {
	/** Session-unique buffer id assigned by the provider. */
	readonly bufferId: string;
	readonly format: ReadbackPixelFormat;
	readonly width: number;
	readonly height: number;
	readonly strideBytes: number;
	readonly byteLength: number;
	readonly transport: SharedMemoryTransport;
}

export interface ReadbackProvider {
	readonly capability: typeof READBACK_CAPABILITY_ID;
	capabilities(): ReadbackProviderCapabilities;
	request(request: ReadbackRequest): Promise<SharedFrameBuffer>;
}
