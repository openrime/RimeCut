import { defineConfig } from "tsup";
import { generateRotatedSeam } from "../../scripts/generate-rotated-seam.mjs";
generateRotatedSeam();

export default defineConfig({
	entry: ["src/index.tsx", "src/runtime.ts"],
	format: ["esm"],
	target: "es2022",
	platform: "browser",
	dts: true,
	clean: true,
	splitting: true,
	external: [
		"rimecut-wasm",
		"@rimecut/media-telemetry",
		"mediabunny",
		"@rimecut/native-host",
		"@rimecut/api",
		"react",
		"react/jsx-runtime",
	],
});
