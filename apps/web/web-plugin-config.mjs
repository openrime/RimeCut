import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export function webPluginConfig(webRoot, suppliedEntry) {
	const entry = resolve(
		webRoot,
		suppliedEntry ?? "src/lib/plugins/plugin-candidates.ts",
	);
	const relativeEntry = relative(webRoot, entry).split(sep).join("/");
	const bundleEntry =
		relativeEntry.startsWith(".") || isAbsolute(relativeEntry)
			? relativeEntry
			: "./" + relativeEntry;
	let root = resolve(webRoot, "../..");
	while (relative(root, entry).split(sep)[0] === "..") root = dirname(root);

	return {
		turbopack: {
			root,
			rules: {
				"mediabunny-prores.mjs": {
					loaders: [require.resolve("./prores-wasm-loader.cjs")],
				},
			},
			resolveAlias: {
				"rimecut-plugin-candidates": bundleEntry,
				"@rimecut/native-host": "./src/shims/native-host.ts",
			},
		},
		webpack(config, { webpack }) {
			if (suppliedEntry) {
				// Next resolves tsconfig paths before Webpack aliases. Replace the
				// request first so both the UI and Worker get the selected manifest.
				config.plugins.push(
					new webpack.NormalModuleReplacementPlugin(
						/^rimecut-plugin-candidates$/,
						entry,
					),
				);
			}
			config.experiments = { ...config.experiments, asyncWebAssembly: true };
			config.resolve.alias["rimecut-plugin-candidates"] = entry;
			config.resolve.alias["@rimecut/native-host"] = resolve(
				webRoot,
				"src/shims/native-host.ts",
			);
			return config;
		},
	};
}
