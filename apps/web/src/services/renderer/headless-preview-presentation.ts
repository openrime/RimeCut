export async function completeHeadlessPreviewPresentation({
	frameIds,
	releaseFrame,
	syncPlaybackOrigin,
}: {
	readonly frameIds: readonly string[];
	releaseFrame(frameId: string): Promise<void>;
	syncPlaybackOrigin(): void;
}): Promise<void> {
	for (const frameId of frameIds) await releaseFrame(frameId);
	syncPlaybackOrigin();
}
