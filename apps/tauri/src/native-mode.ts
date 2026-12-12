export type NativeModeEnvironment = {
	TAURI_ENV_PLATFORM?: string;
	VITE_RIMECUT_PLUGIN_BUNDLE?: string;
	RIMECUT_NATIVE_DECODE?: string;
	RIMECUT_NATIVE_COMPOSITOR?: string;
};

export function supportsNativeMediaPipelines(platform: string): boolean {
	return platform === "macos" || platform === "ios";
}

export function resolveNativeMode(env: NativeModeEnvironment): {
	useNativeDecode: boolean;
	useNativeCompositor: boolean;
	useNativeMediaPaths: boolean;
} {
	const platform = env.TAURI_ENV_PLATFORM ?? "";
	const hasPluginBundle = env.VITE_RIMECUT_PLUGIN_BUNDLE === "1";
	const nativeDecode =
		env.RIMECUT_NATIVE_DECODE ??
		(hasPluginBundle && ["darwin", "ios"].includes(platform) ? "1" : "0");
	const useNativeDecode = nativeDecode === "1";
	const nativeCompositor =
		env.RIMECUT_NATIVE_COMPOSITOR ?? (useNativeDecode ? "1" : "0");

	return {
		useNativeDecode,
		useNativeCompositor: nativeCompositor === "1",
		useNativeMediaPaths: hasPluginBundle,
	};
}
