/** Tauri CLI supplies the target; direct desktop Vite builds use the local OS. */
export function resolveTauriBuildPlatform(
	environment: { TAURI_ENV_PLATFORM?: string },
	hostPlatform: string,
): string {
	const target = environment.TAURI_ENV_PLATFORM || hostPlatform;
	if (target === "win32") return "windows";
	if (target === "macos") return "darwin";
	if (["windows", "darwin", "linux", "android", "ios"].includes(target))
		return target;
	throw new Error(`Unsupported Tauri build platform: ${target}`);
}
