/**
 * Portable media identity used by every host adapter
 * (docs/rimecut-refactor.md §14.3.1, §14.3.3 "类型擦除").
 *
 * The contract deliberately avoids `File`, `Blob`, `ArrayBuffer`,
 * `URL`, `VideoFrame` and every native handle: those don't survive
 * structuredClone in the same shape across the Worker boundary and
 * they don't exist at all inside the Rust runtime. Instead every
 * source is described by a `MediaSourceDescriptor` and every frame
 * result carries an `OpaqueFrameHandle` that the host resolves
 * back to its concrete representation.
 */

export const MEDIA_SOURCE_KINDS = [
	// Browser-uploaded file that the host has already imported into
	// its media pool; the descriptor references it by pool id.
	"pool",
	// Absolute native path (Tauri/CLI). Windows drive letters and
	// UNC prefixes are preserved verbatim.
	"native-path",
	// Sandboxed app-container path (macOS/iOS/Android app storage).
	"app-container-path",
	// Android SAF `content://` URI.
	"content-uri",
	// HTTPS URL for CLI / server-side pipelines. Not exposed by the
	// browser Web adapter because CORS makes it non-portable.
	"remote-url",
] as const;

export type MediaSourceKind = (typeof MEDIA_SOURCE_KINDS)[number];

export interface MediaSourceDescriptor {
	/** Session-unique media id assigned by the engine. */
	readonly mediaId: string;
	readonly kind: MediaSourceKind;
	/** Pool id (`kind: "pool"`) or path / URI depending on `kind`. */
	readonly locator: string;
	/** Detected mime type; `undefined` if the host can't derive one. */
	readonly mimeType?: string;
	/** Optional media telemetry / EXIF blob keyed by parser id. */
	readonly telemetry?: Readonly<Record<string, unknown>>;
}

/** Data-only handle to a runtime-owned frame. Pixel bytes never cross IPC. */
export interface OpaqueFrameHandle {
	readonly frameId: string;
	readonly ownerProviderId: string;
	readonly handleKind: string;
	readonly handleVersion: number;
	readonly width: number;
	readonly height: number;
	readonly ptsMicroseconds: number;
	readonly sampleIndex: number;
	readonly lifetimeToken: string;
	readonly compatibleCapabilities: readonly string[];
	readonly gpuInterop:
		| "none"
		| "webgpu"
		| "metal"
		| "d3d11"
		| "d3d12"
		| "ahardwarebuffer"
		| "vulkan";
}

export interface FrameResult {
	readonly handle: OpaqueFrameHandle;
	readonly capability: string;
	readonly providerId: string;
	/**
	 * Optional structured diagnostics (e.g. panorama stitch confidence,
	 * tracking box count, gyro fusion quaternion RMS). Values MUST be
	 * JSON-serialisable AND small; encoding pixel matrices here is a
	 * protocol violation that the IPC guard rejects.
	 */
	readonly diagnostics?: Readonly<Record<string, unknown>>;
}

/** Data-only acknowledgement returned after a media descriptor is opened. */
export interface MediaHandle {
	readonly mediaId: string;
	readonly descriptorVersion: number;
}

/** Data-only media source; close is an explicit HeadlessSession operation. */
export interface PortableMediaSource {
	readonly descriptor: MediaSourceDescriptor;
}
