export type PreviewInputRevision = {
	readonly generation: number;
	readonly contentRevision: string;
};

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
	return presented && isPlaying && !isScrubbing && nextTime > renderedTime;
}
