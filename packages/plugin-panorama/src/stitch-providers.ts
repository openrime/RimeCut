/**
 * Framework-side catalog for `compute.panorama.stitch/v1`.
 *
 * Resolution key is `(capability, stitchMode)`: the framework never picks a
 * single winning provider and never owns a mode list. A build exposes exactly
 * the modes its registered providers implement — the Public build ships
 * `direct`, a Premium build adds `nn-features` / `opflow`.
 */
import type {
	PanoramaStitchProvider,
	PanoramaStitchRuntime,
} from "@rimecut/panorama-contract";
import { setAvailableStitchModes } from "./stitch-mode-availability";

export interface StitchProviderEntry {
	readonly provider: PanoramaStitchProvider;
	readonly runtime: PanoramaStitchRuntime | null;
}

/**
 * Content default for `panorama.stitchMode`. Not a framework mode list: a
 * build without a `direct` provider simply has no such mode.
 */
export const DEFAULT_PANORAMA_STITCH_MODE = "direct";

let entries: readonly StitchProviderEntry[] = [];
let advertisedModes: readonly string[] = [];
const byMode = new Map<string, StitchProviderEntry>();

/**
 * Modes this entry can actually serve. A provider that brings up a runtime
 * must not advertise modes that runtime cannot serve; a provider without
 * `initRuntime` keeps its own (stateless) modes.
 */
function servableModes(entry: StitchProviderEntry): readonly string[] {
	const declared = entry.provider.stitchModes;
	if (typeof entry.provider.initRuntime !== "function") return declared;
	const runtime = entry.runtime;
	if (!runtime) return [];
	return declared.filter((mode) => runtime.stitchModes.includes(mode));
}

export function setStitchProviderEntries(
	next: readonly StitchProviderEntry[],
): void {
	entries = [...next];
	byMode.clear();
	const modes: string[] = [];
	for (const entry of entries) {
		for (const mode of servableModes(entry)) {
			const existing = byMode.get(mode);
			if (existing) {
				console.warn(
					`[panorama] stitch mode "${mode}" declared by both "${existing.provider.id}" and "${entry.provider.id}"; keeping "${existing.provider.id}"`,
				);
				continue;
			}
			byMode.set(mode, entry);
			modes.push(mode);
		}
	}
	advertisedModes = modes;
	setAvailableStitchModes(modes);
}

export function getStitchProviderEntries(): readonly StitchProviderEntry[] {
	return entries;
}

export function getStitchProviderForMode(
	mode: string,
): PanoramaStitchProvider | null {
	return byMode.get(mode)?.provider ?? null;
}

export function getStitchModeLabel(mode: string): string {
	const provider = getStitchProviderForMode(mode);
	const modeLabel = provider?.stitchModeLabels?.[mode];
	if (modeLabel) return modeLabel;
	if (provider && provider.stitchModes.length === 1 && provider.label) {
		return provider.label;
	}
	return `plugin.panorama.stitch_mode.${mode}`;
}

export function getStitchRuntimeForMode(
	mode: string,
): PanoramaStitchRuntime | null {
	return byMode.get(mode)?.runtime ?? null;
}

/**
 * Provider for surfaces without an element mode (thumbnails, covers, view
 * adapter, inspector). These paths build a stateless pass list, so they must
 * resolve the stateless base mode explicitly: a provider that only serves
 * stateful modes is never substituted.
 */
export function getStitchBaseProvider(): PanoramaStitchProvider | null {
	return byMode.get(DEFAULT_PANORAMA_STITCH_MODE)?.provider ?? null;
}

export function hasStitchProviders(): boolean {
	return entries.length > 0;
}

/**
 * Normalise a stored `panorama.stitchMode` value.
 *
 * An explicit stored mode is returned unchanged even when this build does not
 * serve it: silently switching a project from `direct` to `nn-features` (or the
 * reverse) would change the picture behind the user's back. Callers resolve
 * the provider for the returned mode and fall back to the stateless base when
 * there is none. `null` means the project has no mode and no provider exists.
 */
export function resolveStitchMode(stored: unknown): string | null {
	if (typeof stored === "string" && stored.length > 0) return stored;
	if (byMode.has(DEFAULT_PANORAMA_STITCH_MODE))
		return DEFAULT_PANORAMA_STITCH_MODE;
	return advertisedModes[0] ?? null;
}

export function clearStitchProviderEntries(): void {
	entries = [];
	advertisedModes = [];
	byMode.clear();
	setAvailableStitchModes([]);
}
