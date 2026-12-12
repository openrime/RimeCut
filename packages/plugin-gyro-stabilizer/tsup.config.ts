import { defineConfig } from "tsup";

export default defineConfig({
	entry: ["src/index.tsx", "src/runtime.ts"],
	format: ["esm"],
	target: "es2022",
	platform: "browser",
	dts: true,
	clean: true,
	splitting: false,
	external: [
		"@rimecut/media-telemetry",
		"@rimecut/api",
		"react",
		"react/jsx-runtime",
	],
	noExternal: ["lucide-react"],
});
