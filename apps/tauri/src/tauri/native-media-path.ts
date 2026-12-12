/** Decode the URL transport added by Tauri convertFileSrc, not arbitrary URLs. */
export function nativeMediaPath(locator: string): string {
	if (
		!locator.startsWith("asset://localhost/") &&
		!locator.startsWith("http://asset.localhost/") &&
		!locator.startsWith("https://asset.localhost/")
	)
		return locator;
	const url = new URL(locator);
	let path = decodeURIComponent(url.pathname);
	if (path.startsWith("//")) path = path.slice(1);
	else if (/^\/[A-Za-z]:[/\\]/.test(path) || path.startsWith("/\\\\"))
		path = path.slice(1);
	return path;
}
