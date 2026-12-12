import { defineConfig } from "tsup";

export default defineConfig({
	entry: ["src/index.ts"],
	format: ["esm"],
	target: "es2022",
	platform: "browser",
	dts: true,
	clean: true,
	splitting: false,
	external: ["@rimecut/api", "@rimecut/media-telemetry"],
});
