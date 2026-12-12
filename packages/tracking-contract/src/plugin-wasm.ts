/**
 * Tracking WASM loader. The framework (`apps/web/src/lib/plugins/registry`)
 * exposes plugin WASM modules by feature id; provider packages consume
 * them through this indirection so the shared package has no
 * framework-side coupling.
 *
 * Framework wires the accessor once at startup via
 * `setTrackingWasmAccessor`; provider packages call
 * `loadTrackingPluginWasm()` at runtime.
 */

type TrackingWasmAccessor = (feature: string) => Promise<object> | null;

let accessor: TrackingWasmAccessor | null = null;

export function setTrackingWasmAccessor(next: TrackingWasmAccessor): void {
	accessor = next;
}

export async function loadTrackingPluginWasm(): Promise<object> {
	if (!accessor) {
		throw new Error("Tracking WASM accessor not initialized");
	}
	const modulePromise = accessor("tracking");
	if (!modulePromise) {
		throw new Error("Tracking plugin is not loaded");
	}
	return modulePromise;
}
