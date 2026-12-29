import type { MediaSource, RimeCutPlatform } from "@rimecut/api";

export async function validateNativeMediaSource(
	_source: MediaSource,
	_trackCount: number,
): Promise<void> {
	throw new Error("Native source admission is unavailable in Web");
}

/** Native-only manifests may be bundled, but cannot activate in a browser. */
export function createNativeHostFeature({
	id,
}: {
	readonly id: string;
}): never {
	throw new Error(`Native feature requires a native host: ${id}`);
}

export function createNativeCodecHostServices(): never {
	throw new Error("Native codec host services are unavailable in web");
}

export function assertNativeOperationAvailable(): never {
	throw new Error("Native codec operations are unavailable in web");
}

export async function getNativePluginStatus(
	_pluginId: string,
): Promise<{ readonly loaded: boolean; readonly error?: string }> {
	return { loaded: false, error: "Native plugins are unavailable in web" };
}

export async function invokeNativeBinary(
	_pluginId: string,
	_command: string,
	_payload: Uint8Array,
): Promise<Uint8Array> {
	throw new Error("Native binary invoke is unavailable in web");
}

export async function invokeNative<Output = unknown>(
	_pluginId: string,
	_command: string,
	_payload?: unknown,
): Promise<Output> {
	throw new Error("Native invoke is unavailable in web");
}

export async function invokeNativeGpuProgram(
	_pluginId: string,
	_operation: string,
	_namespace: string,
	_buffers: readonly string[],
	_surfaceId?: string | null,
): Promise<void> {
	throw new Error("Native GPU program invoke is unavailable in web");
}

export function getHostPlatform(): RimeCutPlatform {
	return "web";
}

export function getHostGpuMemoryBudget(): number {
	return 512 * 1024 * 1024;
}

export function recordDecodedFrameSample(): void {}

export function resolveNativeMediaPath(path: string): string {
	return path;
}

export async function allowNativeMediaPath(_path: string): Promise<void> {
	throw new Error("Native media path authorization is unavailable in web");
}

export async function stageFileToTemp(_file: File): Promise<string> {
	throw new Error("Native temp staging is unavailable in web");
}

export function claimRetainedMediaProbe(_nativePath: string): null {
	return null;
}

export async function clearRetainedMediaProbes(): Promise<void> {}

export async function releaseGpuTexture(
	_id: string,
	_retainImage?: boolean,
): Promise<void> {}

export async function setGpuAnalysisLuma(
	_mediaIds: readonly string[],
	_enabled: boolean,
): Promise<boolean> {
	return false;
}

export async function publishGpuPlaybackTextures(): Promise<void> {}

export async function decodeNativeExportFrame(
	_mediaId?: string,
	_timeSecs?: number,
	_pluginId?: string,
	_sequential?: boolean,
): Promise<never> {
	throw new Error("Native export decode is unavailable in web");
}
