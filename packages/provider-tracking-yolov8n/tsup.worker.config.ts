import { copyFile } from "node:fs/promises";
import { dirname } from "node:path";
import { defineConfig } from "tsup";

const wasmName = "rimeflow_tracking_bg.wasm";
const gluePath = "../plugin-tracking/wasm/pkg/rimeflow_tracking.js";

export default defineConfig({
	entry: ["src/worker/tracking-worker.ts"],
	format: ["esm"],
	outDir: "dist",
	clean: false,
	dts: false,
	esbuildPlugins: [
		{
			name: "tracking-wasm-relative-asset",
			setup(build) {
				build.onLoad({ filter: /rimeflow_tracking\.js$/ }, async (args) => {
					const { readFile } = await import("node:fs/promises");
					const source = await readFile(args.path, "utf8");
					// wasm-bindgen's bare default URL is moved alongside this bundled
					// worker. Make it an explicit relative asset for downstream bundlers.
					return {
						contents: source
							.replaceAll(
								`new URL('${wasmName}', import.meta.url)`,
								`new URL('./${wasmName}', import.meta.url)`,
							)
							.replaceAll(
								`new URL("${wasmName}", import.meta.url)`,
								`new URL("./${wasmName}", import.meta.url)`,
							),
						loader: "js",
						resolveDir: dirname(args.path),
					};
				});
			},
		},
	],
	async onSuccess() {
		await copyFile(
			new URL(gluePath.replace(".js", "_bg.wasm"), import.meta.url),
			new URL(`./dist/${wasmName}`, import.meta.url),
		);
	},
});
