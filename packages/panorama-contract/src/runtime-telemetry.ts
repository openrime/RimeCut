import type { PanoramaRuntimeTelemetry } from "./contracts";

type Listener = () => void;

type TelemetryStore = {
	readonly listeners: Set<Listener>;
	readonly samples: Map<string, PanoramaRuntimeTelemetry>;
	snapshot: readonly PanoramaRuntimeTelemetry[];
};

const STORE_KEY = "__rimecutPanoramaRuntimeTelemetry_v1__" as const;
const telemetryGlobal = globalThis as typeof globalThis & {
	[STORE_KEY]?: TelemetryStore;
};
// Tauri's Vite graph can reach this workspace package through both the Web
// source alias and the app dependency graph. Keep one store per JS realm so
// duplicate module instances still publish to the same React subscribers.
telemetryGlobal[STORE_KEY] ??= {
	listeners: new Set<Listener>(),
	samples: new Map<string, PanoramaRuntimeTelemetry>(),
	snapshot: [],
};
const store = telemetryGlobal[STORE_KEY];

function telemetryKey(telemetry: PanoramaRuntimeTelemetry): string {
	return JSON.stringify([
		telemetry.previewSessionId,
		telemetry.providerId,
		telemetry.channel,
		telemetry.instanceKey,
		telemetry.surfaceId,
	]);
}

function publishSnapshot(): void {
	store.snapshot = [...store.samples.values()];
	for (const listener of store.listeners) listener();
}

/** Publish one runtime sample into the main-thread diagnostics store. */
export function reportPanoramaRuntimeTelemetry(
	telemetry: PanoramaRuntimeTelemetry,
): void {
	const key = telemetryKey(telemetry);
	if (telemetry.clear) store.samples.delete(key);
	else {
		// Reinsert so snapshot order also represents report recency.
		store.samples.delete(key);
		store.samples.set(key, telemetry);
	}
	publishSnapshot();
}

/** Clear one retired preview, or all samples on complete plugin teardown. */
export function clearPanoramaRuntimeTelemetry(previewSessionId?: string): void {
	let changed = false;
	for (const [key, sample] of store.samples) {
		if (
			previewSessionId !== undefined &&
			sample.previewSessionId !== previewSessionId
		)
			continue;
		store.samples.delete(key);
		changed = true;
	}
	if (changed) publishSnapshot();
}

export function subscribePanoramaRuntimeTelemetry(
	listener: Listener,
): () => void {
	store.listeners.add(listener);
	return () => store.listeners.delete(listener);
}

export function getPanoramaRuntimeTelemetrySnapshot(): readonly PanoramaRuntimeTelemetry[] {
	return store.snapshot;
}
