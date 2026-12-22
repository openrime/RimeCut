const inFlightByInitializer = new WeakMap<() => Promise<void>, Promise<void>>();

/**
 * Deduplicate concurrent WASM GPU initializations targeting the same binding.
 * Both `initializeGpuRenderer()` and `WasmCompositor.ensureGpuReady()` can run
 * concurrently during startup; sharing one in-flight call avoids racing
 * `capture_webgpu_device()` and creating duplicate WebGPU devices.
 *
 * The entry is cleared once settled so failed attempts remain retryable and
 * subsequent post-init calls hit Rust's fast `GPU_RUNTIME` presence check.
 */
export function initializeWasmGpuOnce(
	cacheKey: () => Promise<void>,
	run: () => Promise<void> = cacheKey,
): Promise<void> {
	const existing = inFlightByInitializer.get(cacheKey);
	if (existing) return existing;
	let started: Promise<void>;
	try {
		started = Promise.resolve(run());
	} catch (error: unknown) {
		return Promise.reject(error);
	}
	const pending = started.finally(() => {
		if (inFlightByInitializer.get(cacheKey) === pending) {
			inFlightByInitializer.delete(cacheKey);
		}
	});
	inFlightByInitializer.set(cacheKey, pending);
	return pending;
}
