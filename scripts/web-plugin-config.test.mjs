import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";
import { webPluginConfig } from "../apps/web/web-plugin-config.mjs";

const require = createRequire(import.meta.url);
test("the Web ProRes loader preserves embedded WASM bytes next to ASCII digits", () => {
	const config = webPluginConfig(process.cwd());
	const { loaders } = config.turbopack.rules["mediabunny-prores.mjs"];
	const load = require(loaders[0]);
	const bytes = "\x00asm\x01\x00\x00\x00\x00\x03\x000\xff";
	const source = "const wasm = `\\0asm\\x01\\0\\0\\0\\0\\x03\\x000\\xff`;";
	const result = load(source);
	assert.notEqual(result, source);
	const restored = Function(`${result} return wasm;`)();
	assert.equal(restored, bytes);
	assert.ok(WebAssembly.validate(Buffer.from(restored, "latin1")));
	const text = "const label = `frame`;";
	assert.equal(load(text), text);
});

const { webpack } = require("next/dist/compiled/webpack/webpack");
const {
	JsConfigPathsPlugin,
} = require("next/dist/build/webpack/plugins/jsconfig-paths-plugin");

test("the selected Web manifest wins over the standalone TypeScript path in main and Worker imports", async () => {
	const fixture = await mkdtemp(path.join(os.tmpdir(), "web-gyro-candidates-"));
	try {
		const webRoot = path.join(fixture, "host/apps/web");
		const basic = path.join(webRoot, "src/lib/plugins/plugin-candidates.ts");
		const external = path.join(fixture, "provider/candidates.cjs");
		await mkdir(path.dirname(basic), { recursive: true });
		await mkdir(path.dirname(external), { recursive: true });
		await writeFile(basic, 'module.exports = "basic";');
		await writeFile(external, 'module.exports = "extended";');
		await writeFile(
			path.join(webRoot, "entry.cjs"),
			'module.exports = require("rimecut-plugin-candidates");',
		);
		for (const [entry, expected] of [
			[undefined, "basic"],
			[external, "extended"],
		]) {
			const config = webPluginConfig(webRoot, entry);
			assert.equal(
				path.resolve(
					webRoot,
					config.turbopack.resolveAlias["rimecut-plugin-candidates"],
				),
				entry ?? basic,
			);
			assert.equal(
				config.turbopack.root,
				entry ? fixture : path.join(fixture, "host"),
			);
			const output = path.join(fixture, expected);
			const compiler = webpack(
				config.webpack(
					{
						mode: "production",
						optimization: { minimize: false },
						target: "node",
						context: webRoot,
						entry: { main: "./entry.cjs", worker: "./entry.cjs" },
						output: {
							path: output,
							filename: "[name].cjs",
							library: { type: "commonjs2" },
						},
						resolve: {
							alias: {},
							plugins: [
								new JsConfigPathsPlugin(
									{
										"rimecut-plugin-candidates": [
											"./src/lib/plugins/plugin-candidates.ts",
										],
									},
									{ baseUrl: webRoot, isImplicit: false },
								),
							],
						},
						plugins: [],
					},
					{ webpack },
				),
			);
			try {
				const stats = await new Promise((resolve, reject) =>
					compiler.run((err, stats) => (err ? reject(err) : resolve(stats))),
				);
				assert.equal(
					stats.hasErrors(),
					false,
					stats.toString({ errors: true }),
				);
				for (const name of ["main", "worker"]) {
					assert.equal(require(path.join(output, name + ".cjs")), expected);
				}
			} finally {
				await new Promise((resolve, reject) =>
					compiler.close((err) => (err ? reject(err) : resolve())),
				);
			}
		}
	} finally {
		await rm(fixture, { recursive: true, force: true });
	}
});
