export type PreviewInputRevision = {
	readonly generation: number;
	readonly contentRevision: string;
};

export type PreviewScopeSignatureCache<TSettings> = {
	readonly projectId: string;
	readonly settings: TSettings;
	readonly sceneId: string;
	readonly renderInputVersion: number;
	readonly overridesKey: string;
	readonly signature: string;
};

export function resolvePreviewScopeRevision<TSettings, TOverride>({
	cache,
	projectId,
	settings,
	sceneId,
	renderInputVersion,
	panoramaOverrides,
	sourceRevision,
}: {
	cache: PreviewScopeSignatureCache<TSettings> | null;
	projectId: string;
	settings: TSettings;
	sceneId: string;
	renderInputVersion: number;
	panoramaOverrides: ReadonlyMap<string, TOverride>;
	sourceRevision: (signature: string) => number;
}): {
	readonly nextCache: PreviewScopeSignatureCache<TSettings>;
	readonly scopeRevision: number;
} {
	const overridesKey =
		panoramaOverrides.size === 0 ? "" : JSON.stringify([...panoramaOverrides]);
	const nextCache =
		cache &&
		cache.projectId === projectId &&
		cache.settings === settings &&
		cache.sceneId === sceneId &&
		cache.renderInputVersion === renderInputVersion &&
		cache.overridesKey === overridesKey
			? cache
			: {
					projectId,
					settings,
					sceneId,
					renderInputVersion,
					overridesKey,
					signature: JSON.stringify([
						projectId,
						settings,
						sceneId,
						renderInputVersion,
						overridesKey,
					]),
				};
	return {
		nextCache,
		scopeRevision: sourceRevision(nextCache.signature),
	};
}

export function matchesPreviewInputRevision(
	request: PreviewInputRevision,
	generation: number,
	contentRevision: string,
): boolean {
	return (
		request.generation === generation &&
		request.contentRevision === contentRevision
	);
}

export function shouldRenderPreviewDuringExport({
	isExporting,
}: {
	isExporting: boolean;
}): boolean {
	return !isExporting;
}

export function resolvePreviewRenderTime(
	currentTime: number,
	lastFrameTime: number,
): number {
	return Number.isFinite(currentTime) && Number.isFinite(lastFrameTime)
		? Math.min(currentTime, lastFrameTime)
		: 0;
}

/**
 * Unified playback continuation policy shared by Worker and asynchronous
 * main-thread preview drivers: re-enter immediately after a frame finishes
 * presenting only when playback is active, not scrubbing, not already handed
 * off to an overlapping slot, and the playhead has advanced past the rendered
 * timestamp.
 */
export function shouldContinuePreviewPlayback({
	presented,
	isPlaying,
	isScrubbing,
	renderedTime,
	nextTime,
	deliveryHandedOff = false,
	enabled = true,
}: {
	readonly presented: boolean;
	readonly isPlaying: boolean;
	readonly isScrubbing: boolean;
	readonly renderedTime: number | undefined;
	readonly nextTime: number;
	readonly deliveryHandedOff?: boolean;
	readonly enabled?: boolean;
}): boolean {
	return (
		enabled &&
		!deliveryHandedOff &&
		presented &&
		isPlaying &&
		!isScrubbing &&
		renderedTime !== undefined &&
		nextTime > renderedTime
	);
}

export function shouldContinueWorkerPlayback({
	presented,
	isPlaying,
	isScrubbing,
	renderedTime,
	nextTime,
}: {
	presented: boolean;
	isPlaying: boolean;
	isScrubbing: boolean;
	renderedTime: number;
	nextTime: number;
}): boolean {
	return shouldContinuePreviewPlayback({
		presented,
		isPlaying,
		isScrubbing,
		renderedTime,
		nextTime,
	});
}

export function shouldContinueNativePreviewPlayback({
	presented,
	deliveryHandedOff,
	isNativeDecode,
	isPlaying,
	isScrubbing,
	renderedTime,
	nextTime,
}: {
	presented: boolean;
	deliveryHandedOff: boolean;
	isNativeDecode: boolean;
	isPlaying: boolean;
	isScrubbing: boolean;
	renderedTime: number | undefined;
	nextTime: number;
}): boolean {
	return shouldContinuePreviewPlayback({
		presented,
		deliveryHandedOff,
		enabled: isNativeDecode,
		isPlaying,
		isScrubbing,
		renderedTime,
		nextTime,
	});
}
