/**
 * Stable FNV1a32 hash of a packed panorama calibration buffer. Used by
 * `PanoramaStitchFrameContext.calibrationHash` so provider runtimes can
 * cache per-calibration solver state without cross-package coupling.
 */
export function hashPanoramaCalibration(values: readonly number[]): string {
	let hash = 0x811c9dc5;
	const bytes = new Uint8Array(new Float32Array(values).buffer);
	for (const byte of bytes) {
		hash ^= byte;
		hash = Math.imul(hash, 0x01000193);
	}
	return `fnv1a32:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}
