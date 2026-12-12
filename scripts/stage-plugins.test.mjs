import { afterEach, describe, expect, test } from "bun:test";
import {
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { stagePlugins } from "./stage-plugins.mjs";

const nativeExtension =
	process.platform === "win32"
		? "dll"
		: process.platform === "darwin"
			? "dylib"
			: "so";
const nativePrefix = process.platform === "win32" ? "" : "lib";
const nativeFileName = `${nativePrefix}example.${nativeExtension}`;

const temporaryDirectories = [];
const originalTauriPlatform = process.env.TAURI_ENV_PLATFORM;

async function makeTemporaryRepository() {
	const directory = await mkdtemp(
		path.join(tmpdir(), "rimecut-stage-plugins-"),
	);
	temporaryDirectories.push(directory);
	return directory;
}

async function makePlugin(
	repositoryDirectory,
	directory,
	manifest,
	files = {},
) {
	const pluginDirectory = path.join(repositoryDirectory, directory);
	await mkdir(pluginDirectory, { recursive: true });
	await writeFile(
		path.join(pluginDirectory, "package.json"),
		`${JSON.stringify(manifest, null, 2)}\n`,
	);
	for (const [relativePath, contents] of Object.entries(files)) {
		const filePath = path.join(pluginDirectory, relativePath);
		await mkdir(path.dirname(filePath), { recursive: true });
		await writeFile(filePath, contents);
	}
}

afterEach(async () => {
	if (originalTauriPlatform === undefined) {
		delete process.env.TAURI_ENV_PLATFORM;
	} else {
		process.env.TAURI_ENV_PLATFORM = originalTauriPlatform;
	}
	await Promise.all(
		temporaryDirectories
			.splice(0)
			.map((directory) => rm(directory, { recursive: true, force: true })),
	);
});

describe("stagePlugins", () => {
	test("core mode removes stale files and leaves an empty staging root", async () => {
		const repositoryDirectory = await makeTemporaryRepository();
		const stageDirectory = path.join(repositoryDirectory, "stage");
		await mkdir(path.join(stageDirectory, "stale-plugin"), { recursive: true });
		await writeFile(
			path.join(stageDirectory, "stale-plugin", "index.js"),
			"stale",
		);

		const staged = await stagePlugins({
			repositoryDirectory,
			stageDirectory,
			log: () => {},
		});

		expect(staged).toEqual([]);
		expect(await readdir(stageDirectory)).toEqual([]);
	});

	test("plugin mode copies only declared runtime artifacts", async () => {
		const repositoryDirectory = await makeTemporaryRepository();
		const sourceDirectory = "plugins/plugin-example";
		const manifest = {
			name: "@rimecut/plugin-example",
			"rimecut-native": {
				artifact: `./dist/native/{prefix}example.{ext}`,
			},
			"rimecut-plugin": { id: "example" },
			main: "./dist/index.js",
		};
		await makePlugin(repositoryDirectory, sourceDirectory, manifest, {
			"dist/index.js": "export default {};",
			"dist/assets/data.json": '{"copied":true}',
			[`dist/native/${nativeFileName}`]: "native",
		});

		const staged = await stagePlugins({
			repositoryDirectory,
			stageDirectory: path.join(repositoryDirectory, "stage"),
			pluginDirectories: [sourceDirectory],
			log: () => {},
		});

		expect(staged).toEqual(["example"]);
		expect(
			JSON.parse(
				await readFile(
					path.join(repositoryDirectory, "stage/example/package.json"),
					"utf8",
				),
			),
		).toEqual(manifest);
		expect(
			await readFile(
				path.join(repositoryDirectory, "stage/example/dist/index.js"),
				"utf8",
			),
		).toBe("export default {};");
		await expect(
			readFile(
				path.join(repositoryDirectory, "stage/example/dist/assets/data.json"),
				"utf8",
			),
		).rejects.toHaveProperty("code", "ENOENT");
		expect(
			await readFile(
				path.join(
					repositoryDirectory,
					"stage/example/dist/native",
					nativeFileName,
				),
				"utf8",
			),
		).toBe("native");
	});

	test("plugin mode fails when the manifest entry does not exist", async () => {
		const repositoryDirectory = await makeTemporaryRepository();
		const sourceDirectory = "plugins/plugin-missing";
		await makePlugin(repositoryDirectory, sourceDirectory, {
			name: "@rimecut/plugin-missing",
			"rimecut-plugin": { id: "missing" },
			main: "./dist/index.js",
		});

		await expect(
			stagePlugins({
				repositoryDirectory,
				stageDirectory: path.join(repositoryDirectory, "stage"),
				pluginDirectories: [sourceDirectory],
				log: () => {},
			}),
		).rejects.toThrow("Plugin missing entry does not exist");
	});

	test("native-only plugin stages from package metadata", async () => {
		const repositoryDirectory = await makeTemporaryRepository();
		const sourceDirectory = "plugins/plugin-native";
		await makePlugin(
			repositoryDirectory,
			sourceDirectory,
			{
				name: "@rimecut/plugin-native",
				"rimecut-plugin": { id: "native" },
				"rimecut-native": {
					artifact: `./dist/native/{prefix}example.{ext}`,
				},
			},
			{
				[`dist/native/${nativeFileName}`]: "native-only",
			},
		);

		const staged = await stagePlugins({
			repositoryDirectory,
			stageDirectory: path.join(repositoryDirectory, "stage"),
			pluginDirectories: [sourceDirectory],
			log: () => {},
		});

		expect(staged).toEqual(["native"]);
		expect(
			await readFile(
				path.join(
					repositoryDirectory,
					"stage/native/dist/native",
					nativeFileName,
				),
				"utf8",
			),
		).toBe("native-only");
	});

	for (const platform of ["macos", "ios", "android"]) {
		test(`does not stage a Windows-only plugin for ${platform}`, async () => {
			process.env.TAURI_ENV_PLATFORM = platform;
			const repositoryDirectory = await makeTemporaryRepository();
			const sourceDirectory = "plugins/plugin-windows-solver";
			await makePlugin(repositoryDirectory, sourceDirectory, {
				name: "@rimecut/plugin-windows-solver",
				"rimecut-plugin": {
					id: "windows-solver",
					platforms: ["windows"],
				},
				"rimecut-native": {
					artifact: "./dist/native/pano_controlpts_tauri.dll",
				},
			});

			const stageDirectory = path.join(repositoryDirectory, "stage");
			const staged = await stagePlugins({
				repositoryDirectory,
				stageDirectory,
				pluginDirectories: [sourceDirectory],
				log: () => {},
			});

			expect(staged).toEqual([]);
			expect(await readdir(stageDirectory)).toEqual([]);
		});
	}

	for (const platform of ["macos", "linux", "ios", "android"]) {
		test(`stages a cross-platform plugin without its Windows native bundle for ${platform}`, async () => {
			process.env.TAURI_ENV_PLATFORM = platform;
			const repositoryDirectory = await makeTemporaryRepository();
			const sourceDirectory = "plugins/plugin-cross-platform";
			await makePlugin(
				repositoryDirectory,
				sourceDirectory,
				{
					name: "@rimecut/plugin-cross-platform",
					"rimecut-plugin": {
						id: "cross-platform",
						platforms: ["windows", "macos", "linux", "ios", "android"],
					},
					"rimecut-native": {
						artifact: "./dist/native/pano_controlpts_tauri.dll",
						platforms: ["windows"],
					},
					main: "./dist/index.js",
				},
				{
					"dist/index.js": "export default {};",
					"dist/native/pano_controlpts_tauri.dll": "native",
				},
			);

			const stageDirectory = path.join(repositoryDirectory, "stage");
			const staged = await stagePlugins({
				repositoryDirectory,
				stageDirectory,
				pluginDirectories: [sourceDirectory],
				log: () => {},
			});

			expect(staged).toEqual(["cross-platform"]);
			expect(
				await readFile(
					path.join(stageDirectory, "cross-platform/dist/index.js"),
					"utf8",
				),
			).toBe("export default {};");
			expect(
				await readdir(path.join(stageDirectory, "cross-platform/dist")),
			).not.toContain("native");
		});
	}

	test("stages a Windows-scoped native bundle on Windows", async () => {
		process.env.TAURI_ENV_PLATFORM = "windows";
		const repositoryDirectory = await makeTemporaryRepository();
		const sourceDirectory = "plugins/plugin-cross-platform";
		await makePlugin(
			repositoryDirectory,
			sourceDirectory,
			{
				name: "@rimecut/plugin-cross-platform",
				"rimecut-plugin": {
					id: "cross-platform",
					platforms: ["windows", "macos", "linux", "ios", "android"],
				},
				"rimecut-native": {
					artifact: "./dist/native/pano_controlpts_tauri.dll",
					platforms: ["windows"],
				},
				main: "./dist/index.js",
			},
			{
				"dist/index.js": "export default {};",
				"dist/native/pano_controlpts_tauri.dll": "native",

			},
		);

		const stageDirectory = path.join(repositoryDirectory, "stage");
		const staged = await stagePlugins({
			repositoryDirectory,
			stageDirectory,
			pluginDirectories: [sourceDirectory],
			log: () => {},
		});

		expect(staged).toEqual(["cross-platform"]);
		expect(
			await readdir(path.join(stageDirectory, "cross-platform/dist/native")),
		).toEqual(["pano_controlpts_tauri.dll"]);
	});

	test("stages declared plugin assets", async () => {
		const repositoryDirectory = await makeTemporaryRepository();
		const sourceDirectory = "plugins/plugin-worker";
		await makePlugin(
			repositoryDirectory,
			sourceDirectory,
			{
				name: "@rimecut/plugin-worker",
				"rimecut-plugin": {
					id: "worker",
					assets: ["dist/controlpts/solver-worker.js"],
				},
				main: "./dist/index.js",
			},
			{
				"dist/index.js": "export default {};",
				"dist/controlpts/solver-worker.js": "self.onmessage = () => {};",
			},
		);
		const stageDirectory = path.join(repositoryDirectory, "stage");
		await stagePlugins({
			repositoryDirectory,
			stageDirectory,
			pluginDirectories: [sourceDirectory],
			log: () => {},
		});
		expect(
			await readFile(
				path.join(stageDirectory, "worker/dist/controlpts/solver-worker.js"),
				"utf8",
			),
		).toBe("self.onmessage = () => {};");
	});
});
