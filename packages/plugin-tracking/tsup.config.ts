import { defineConfig } from "tsup";

export default defineConfig({
	entry: ["src/index.tsx"],
	format: ["esm"],
	target: "es2022",
	platform: "browser",
	dts: true,
	clean: true,
	splitting: false,
	external: ["@rimecut/api", "react", "react/jsx-runtime"],
	noExternal: ["lucide-react"],
});
