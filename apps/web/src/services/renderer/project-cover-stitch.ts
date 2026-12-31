/** Independent Web thumbnails cannot submit Worker detector programs. */
export function projectCoverStitchOverride(
	independentWebCover: boolean | undefined,
	mode: unknown,
): "direct" | undefined {
	return independentWebCover &&
		(mode === "nn-features" || mode === "opflow-fusion")
		? "direct"
		: undefined;
}
