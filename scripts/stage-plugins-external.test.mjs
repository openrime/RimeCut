import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { stagePlugins } from "./stage-plugins.mjs";

const previousStage = process.env.RIMECUT_PLUGIN_STAGE_DIR;
const roots = [];
const execFileAsync = promisify(execFile);

afterEach(async () => {
	if (previousStage === undefined) delete process.env.RIMECUT_PLUGIN_STAGE_DIR;
	else process.env.RIMECUT_PLUGIN_STAGE_DIR = previousStage;
	await Promise.all(
		roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
	);
});

async function makeExternalPlugin(
	external,
	id,
	packageFields = {},
	files = {},
) {
	const pluginDirectory = path.join(external, id);
	await mkdir(pluginDirectory, { recursive: true });
	const packageJson = {
		...packageFields,
		"rimecut-plugin": {
			id,
			type: "content",
			apiVersion: "^0.5.0",
			...packageFields["rimecut-plugin"],
		},
	};
	await writeFile(
		path.join(pluginDirectory, "package.json"),
		JSON.stringify(packageJson, null, 2),
	);
	for (const [relativePath, contents] of Object.entries(files)) {
		const filePath = path.join(pluginDirectory, relativePath);
		await mkdir(path.dirname(filePath), { recursive: true });
		await writeFile(filePath, contents);
	}
}

test("local core staging remains loadable in Node without a built API package", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "rimecut-local-stage-"));
	roots.push(root);
	const stageDirectory = path.join(root, "stage");
	const moduleUrl = new URL("./stage-plugins.mjs", import.meta.url).href;
	await execFileAsync(
		"node",
		[
			"--input-type=module",
			"--eval",
			`const { stagePlugins } = await import(${JSON.stringify(moduleUrl)}); await stagePlugins({ repositoryDirectory: ${JSON.stringify(root)}, stageDirectory: ${JSON.stringify(stageDirectory)}, log: () => {} });`,
		],
		{
			env: { ...process.env, RIMECUT_PLUGIN_STAGE_DIR: "" },
		},
	);
	expect(await readdir(stageDirectory)).toEqual([]);
});

describe("external plugin stage", () => {
	test("copies a validated premium-owned stage without undeclared files", async () => {
		const root = await mkdtemp(path.join(tmpdir(), "rimecut-external-stage-"));
		const externalRoot = await mkdtemp(
			path.join(tmpdir(), "rimecut-premium-stage-"),
		);
		roots.push(root, externalRoot);
		const external = path.join(externalRoot, "plugins");
		const destination = path.join(root, "host-resources");
		await makeExternalPlugin(
			external,
			"native-windows",
			{
				main: "./dist/index.js",
				"rimecut-plugin": {
					id: "native-windows",
					type: "content",
					apiVersion: "^0.5.0",
				},
			},
			{
				"dist/index.js": "export default {};",
				"dist/undeclared.js": "must not be staged",
			},
		);
		process.env.RIMECUT_PLUGIN_STAGE_DIR = external;
		await stagePlugins({
			repositoryDirectory: root,
			stageDirectory: destination,
			platform: "windows",
			log: () => {},
		});
		expect(
			(await readdir(path.join(destination, "native-windows"))).sort(),
		).toEqual(["dist", "package.json"]);
		expect(
			(await readdir(path.join(destination, "native-windows", "dist"))).sort(),
		).toEqual(["index.js"]);
	});

	test("copies only declared external native runtime dependencies", async () => {
		const root = await mkdtemp(path.join(tmpdir(), "rimecut-external-stage-"));
		const externalRoot = await mkdtemp(
			path.join(tmpdir(), "rimecut-premium-stage-"),
		);
		roots.push(root, externalRoot);
		const external = path.join(externalRoot, "plugins");
		const destination = path.join(root, "host-resources");
		await makeExternalPlugin(
			external,
			"panorama-adaptive",
			{
				main: "./dist/index.js",
				"rimecut-plugin": {
					id: "panorama-adaptive",
					type: "pipeline",
					apiVersion: "^0.5.0",
					platforms: ["windows"],
					provides: [{ capability: "compute.panorama.stitch/v1" }],
				},
				"rimecut-native": {
					artifact: "./dist/native/pano_controlpts_tauri.dll",
					platforms: ["windows"],
					runtimeArtifacts: [
						"./dist/native/pano_solver.dll",
						"./dist/native/opencv_core4.dll",
					],
				},
			},
			{
				"dist/index.js": "export default {};",
				"dist/native/pano_controlpts_tauri.dll": "host",
				"dist/native/pano_solver.dll": "solver",
				"dist/native/opencv_core4.dll": "opencv",
				"dist/native/undeclared.dll": "must not be staged",
			},
		);
		process.env.RIMECUT_PLUGIN_STAGE_DIR = external;
		await stagePlugins({
			repositoryDirectory: root,
			stageDirectory: destination,
			platform: "windows",
			log: () => {},
		});
		expect(
			(
				await readdir(
					path.join(destination, "panorama-adaptive", "dist", "native"),
				)
			).sort(),
		).toEqual([
			"opencv_core4.dll",
			"pano_controlpts_tauri.dll",
			"pano_solver.dll",
		]);
	});

	test("rejects traversal in external native runtime dependencies", async () => {
		const root = await mkdtemp(path.join(tmpdir(), "rimecut-external-stage-"));
		const externalRoot = await mkdtemp(
			path.join(tmpdir(), "rimecut-premium-stage-"),
		);
		roots.push(root, externalRoot);
		const external = path.join(externalRoot, "plugins");
		await makeExternalPlugin(
			external,
			"runtime-traversal",
			{
				main: "./dist/index.js",
				"rimecut-native": {
					artifact: "./dist/native/host.dll",
					runtimeArtifacts: ["../outside.dll"],
				},
			},
			{
				"dist/index.js": "export default {};",
				"dist/native/host.dll": "host",
			},
		);
		process.env.RIMECUT_PLUGIN_STAGE_DIR = external;
		await expect(
			stagePlugins({
				repositoryDirectory: root,
				stageDirectory: path.join(root, "host-resources"),
				platform: "windows",
				log: () => {},
			}),
		).rejects.toThrow(/runtime artifact|dist\/native|relative/i);
	});

	test("skips native runtime closure when the plugin excludes the target platform", async () => {
		const platform = "macos";
		const root = await mkdtemp(path.join(tmpdir(), "rimecut-external-stage-"));
		const externalRoot = await mkdtemp(
			path.join(tmpdir(), "rimecut-premium-stage-"),
		);
		roots.push(root, externalRoot);
		const external = path.join(externalRoot, "plugins");
		await makeExternalPlugin(
			external,
			"windows-only",
			{
				main: "./dist/index.js",
				"rimecut-plugin": {
					id: "windows-only",
					type: "pipeline",
					apiVersion: "^0.5.0",
					platforms: ["windows"],
				},
				"rimecut-native": {
					artifact: "./dist/native/host.dll",
					platforms: ["windows"],
					runtimeArtifacts: ["./dist/native/solver.dll"],
				},
			},
			{
				"dist/index.js": "export default {};",
			},
		);
		process.env.RIMECUT_PLUGIN_STAGE_DIR = external;
		expect(
			await stagePlugins({
				repositoryDirectory: root,
				stageDirectory: path.join(root, "host-resources"),
				platform,
			}),
		).toEqual([]);
	});

	test("skips a native closure when only another platform is declared", async () => {
		const platform = "macos";
		const root = await mkdtemp(path.join(tmpdir(), "rimecut-external-stage-"));
		const externalRoot = await mkdtemp(
			path.join(tmpdir(), "rimecut-premium-stage-"),
		);
		roots.push(root, externalRoot);
		const external = path.join(externalRoot, "plugins");
		await makeExternalPlugin(
			external,
			"cross-platform-native",
			{
				main: "./dist/index.js",
				"rimecut-plugin": {
					id: "cross-platform-native",
					type: "pipeline",
					apiVersion: "^0.5.0",
					platforms: ["macos"],
				},
				"rimecut-native": {
					artifact: "./dist/native/host.dll",
					platforms: ["windows"],
					runtimeArtifacts: ["./dist/native/solver.dll"],
				},
			},
			{
				"dist/index.js": "export default {};",
			},
		);
		process.env.RIMECUT_PLUGIN_STAGE_DIR = external;
		await stagePlugins({
			repositoryDirectory: root,
			stageDirectory: path.join(root, "host-resources"),
			platform,
		});
		expect(
			await readdir(
				path.join(root, "host-resources", "cross-platform-native", "dist"),
			),
		).toEqual(["index.js"]);
	});

	test("rejects external traversal in declared main, WASM, and native artifacts", async () => {
		const cases = [
			["main", { main: "../outside.js" }],
			[
				"WASM",
				{
					"rimecut-plugin": {
						wasm: [{ id: "compute", binary: "../outside.wasm" }],
					},
				},
			],
			[
				"native",
				{
					main: "./dist/index.js",
					"rimecut-native": { artifact: "../outside.dll" },
				},
			],
		];
		for (const [kind, packageFields] of cases) {
			const root = await mkdtemp(
				path.join(tmpdir(), "rimecut-external-stage-"),
			);
			const externalRoot = await mkdtemp(
				path.join(tmpdir(), "rimecut-premium-stage-"),
			);
			const external = path.join(externalRoot, "plugins");
			await makeExternalPlugin(
				external,
				`traversal-${kind.toLowerCase()}`,
				packageFields,
				{ "dist/index.js": "export default {};" },
			);
			process.env.RIMECUT_PLUGIN_STAGE_DIR = external;
			await expect(
				stagePlugins({
					repositoryDirectory: root,
					stageDirectory: path.join(root, "host-resources"),
					log: () => {},
				}),
			).rejects.toThrow();
		}
	});

	test("rejects an external stage with an invalid manifest or platform", async () => {
		for (const [id, pluginManifest] of [
			["invalid-api", { apiVersion: "^9.0.0" }],
			["invalid-platform", { platforms: ["plan9"] }],
			["invalid-provides", { provides: [{ capability: "not-a-capability" }] }],
		]) {
			const root = await mkdtemp(
				path.join(tmpdir(), "rimecut-external-stage-"),
			);
			const externalRoot = await mkdtemp(
				path.join(tmpdir(), "rimecut-premium-stage-"),
			);
			roots.push(root, externalRoot);
			const external = path.join(externalRoot, "plugins");
			await makeExternalPlugin(
				external,
				id,
				{ main: "./dist/index.js", "rimecut-plugin": pluginManifest },
				{ "dist/index.js": "export default {};" },
			);
			process.env.RIMECUT_PLUGIN_STAGE_DIR = external;
			await expect(
				stagePlugins({
					repositoryDirectory: root,
					stageDirectory: path.join(root, "host-resources"),
					log: () => {},
				}),
			).rejects.toThrow();
		}
	});

	test("rejects an external stage whose manifest id is not its directory", async () => {
		const root = await mkdtemp(path.join(tmpdir(), "rimecut-external-stage-"));
		const externalRoot = await mkdtemp(
			path.join(tmpdir(), "rimecut-premium-stage-"),
		);
		roots.push(root, externalRoot);
		const external = path.join(externalRoot, "plugins");
		await mkdir(path.join(external, "wrong-directory"), { recursive: true });
		await writeFile(
			path.join(external, "wrong-directory", "package.json"),
			JSON.stringify({
				"rimecut-plugin": {
					id: "actual-id",
					type: "content",
					apiVersion: "^0.5.0",
				},
			}),
		);
		process.env.RIMECUT_PLUGIN_STAGE_DIR = external;
		await expect(
			stagePlugins({
				repositoryDirectory: root,
				stageDirectory: path.join(root, "host-resources"),
				platform: "windows",
				log: () => {},
			}),
		).rejects.toThrow(/id mismatch/);
	});

	test("stages the transitive JavaScript graph for a split external plugin", async () => {
		const root = await mkdtemp(path.join(tmpdir(), "rimecut-external-stage-"));
		const externalRoot = await mkdtemp(
			path.join(tmpdir(), "rimecut-premium-stage-"),
		);
		roots.push(root, externalRoot);
		const external = path.join(externalRoot, "plugins");
		await makeExternalPlugin(
			external,
			"split-external",
			{
				main: "./dist/index.js",
				"rimecut-plugin": {
					id: "split-external",
					type: "pipeline",
					apiVersion: "^0.5.0",
				},
			},
			{
				"dist/index.js": [
					'import { shared } from "./chunk-SHARED.js";',
					"export const value = shared;",
					'export const lazy = () => import("./runtime.js");',
				].join("\n"),
				"dist/chunk-SHARED.js": "export const shared = 1;\n",
				"dist/runtime.js":
					'import { shared } from "./chunk-SHARED.js";\nexport const runtime = shared + 1;\n',
				"dist/undeclared.js": "must not be staged",
			},
		);
		process.env.RIMECUT_PLUGIN_STAGE_DIR = external;
		await stagePlugins({
			repositoryDirectory: root,
			stageDirectory: path.join(root, "host-resources"),
			log: () => {},
		});
		expect(
			(
				await readdir(path.join(root, "host-resources/split-external/dist"))
			).sort(),
		).toEqual(["chunk-SHARED.js", "index.js", "runtime.js"]);
	});
});
