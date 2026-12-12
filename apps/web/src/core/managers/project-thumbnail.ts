export function captureProjectThumbnail({
	sourceCanvas,
	targetCanvas,
	maxWidth = 480,
}: {
	sourceCanvas: HTMLCanvasElement;
	targetCanvas: HTMLCanvasElement;
	maxWidth?: number;
}): string | null {
	if (
		!Number.isFinite(sourceCanvas.width) ||
		!Number.isFinite(sourceCanvas.height) ||
		sourceCanvas.width <= 0 ||
		sourceCanvas.height <= 0 ||
		!Number.isFinite(maxWidth) ||
		maxWidth <= 0
	) {
		return null;
	}

	const scale = Math.min(1, maxWidth / sourceCanvas.width);
	targetCanvas.width = Math.max(1, Math.round(sourceCanvas.width * scale));
	targetCanvas.height = Math.max(1, Math.round(sourceCanvas.height * scale));
	const context = targetCanvas.getContext("2d");
	if (!context) return null;

	context.drawImage(
		sourceCanvas,
		0,
		0,
		targetCanvas.width,
		targetCanvas.height,
	);
	return targetCanvas.toDataURL("image/jpeg", 0.7);
}
