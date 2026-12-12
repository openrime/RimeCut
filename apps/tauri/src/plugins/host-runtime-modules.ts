import * as ApiRuntime from "@rimecut/api";

export const API_RUNTIME_MODULES = {
	"@rimecut/api": ApiRuntime,
	"@rimecut/api/react": ApiRuntime,
};

export const REQUIRED_HOST_RUNTIME_MODULES = [
	"@rimecut/api",
	"@rimecut/api/react",
	"@rimecut/gyro-contract",
	"@rimecut/gyro-engine-wasm",
	"@rimecut/media-telemetry",
	"@rimecut/panorama-contract",
	"@rimecut/tracking-contract",
] as const;

export function validateHostRuntimeModules(
	modules: Readonly<Record<string, object>>,
): void {
	for (const specifier of REQUIRED_HOST_RUNTIME_MODULES) {
		if (!modules[specifier]) {
			throw new Error(`Missing host runtime module: ${specifier}`);
		}
	}
}
