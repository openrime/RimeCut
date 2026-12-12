import { afterEach, describe, expect, test } from "bun:test";
import {
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { stagePlugins } from "./stage-plugins.mjs";
import { collectStagedScriptGraph } from "./staged-module-graph.mjs";

const temporaryDirectories = [];

async function makeRepository() {
	const directory = await mkdtemp(path.join(tmpdir(), "rimecut-split-stage-"));
	temporaryDirectories.push(directory);
	return directory;
}

async function makePlugin(repositoryDirectory, directory, manifest, files) {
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

async function stageLocal(repositoryDirectory, files, manifest = {}) {
	const sourceDirectory = "plugins/plugin-split";
	await makePlugin(
		repositoryDirectory,
		sourceDirectory,
		{
			name: "@rimecut/plugin-split",
			"rimecut-plugin": { id: "split" },
			main: "./dist/index.js",
			...manifest,
		},
		files,
	);
	return stagePlugins({
		repositoryDirectory,
		stageDirectory: path.join(repositoryDirectory, "stage"),
		pluginDirectories: [sourceDirectory],
		log: () => {},
	});
}

async function splitGraph(repositoryDirectory, limits) {
	const pluginDirectory = path.join(
		repositoryDirectory,
		"plugins/plugin-split",
	);
	return collectStagedScriptGraph({
		mainPath: path.join(pluginDirectory, "dist/index.js"),
		pluginDirectory,
		pluginId: "split",
		readSource: (modulePath) => readFile(modulePath, "utf8"),
		limits,
	});
}

afterEach(async () => {
	await Promise.all(
		temporaryDirectories
			.splice(0)
			.map((directory) => rm(directory, { recursive: true, force: true })),
	);
});

describe("split plugin staging", () => {
	test("stages the complete transitive relative module graph without unrelated files", async () => {
		const repositoryDirectory = await makeRepository();
		await stageLocal(repositoryDirectory, {
			"dist/index.js": [
				'import { shared } from "./chunks/shared.js";',
				'import { view } from "./chunks/view.js";',
				"export const value = shared + view;",
				'export const lazy = () => import("./runtime.js");',
			].join("\n"),
			"dist/chunks/shared.js": "export const shared = 1;\n",
			"dist/chunks/view.js":
				'import { shared } from "./shared.js";\nexport const view = shared + 1;\n',
			"dist/runtime.js":
				'import { shared } from "./chunks/shared.js";\nexport const runtime = shared + 2;\n',
			"dist/nested/entry.js":
				'import { shared } from "../chunks/shared.js";\nexport const nested = shared + 3;\n',
			"dist/unused.js": "export const unused = true;\n",
		});

		const stagedDirectory = path.join(repositoryDirectory, "stage/split/dist");
		expect((await readdir(stagedDirectory)).sort()).toEqual([
			"chunks",
			"index.js",
			"runtime.js",
		]);
		expect(
			(await readdir(path.join(stagedDirectory, "chunks"))).sort(),
		).toEqual(["shared.js", "view.js"]);
		expect(
			await readFile(path.join(stagedDirectory, "runtime.js"), "utf8"),
		).toContain("./chunks/shared.js");
		await expect(
			readFile(path.join(stagedDirectory, "unused.js"), "utf8"),
		).rejects.toHaveProperty("code", "ENOENT");
	});

	test("stages literal dynamic imports and re-exports in the graph", async () => {
		const repositoryDirectory = await makeRepository();
		await stageLocal(repositoryDirectory, {
			"dist/index.js": [
				'export { shared } from "./shared.js";',
				'export * from "./all.js";',
				'export const lazy = () => import("./lazy.js");',
			].join("\n"),
			"dist/shared.js": "export const shared = 1;\n",
			"dist/all.js": "export const all = 2;\n",
			"dist/lazy.js": "export const lazy = 3;\n",
		});

		const staged = await readFile(
			path.join(repositoryDirectory, "stage/split/dist/lazy.js"),
			"utf8",
		);
		expect(staged).toContain("export const lazy = 3");
		expect(
			(
				await readdir(path.join(repositoryDirectory, "stage/split/dist"))
			).sort(),
		).toEqual(["all.js", "index.js", "lazy.js", "shared.js"]);
	});

	test("rejects a missing transitive module with an actionable diagnosis", async () => {
		const repositoryDirectory = await makeRepository();
		await expect(
			stageLocal(repositoryDirectory, {
				"dist/index.js": 'import { missing } from "./chunks/missing.js";\n',
			}),
		).rejects.toThrow(/missing\.js.*not found|does not exist|missing/i);
	});

	test("rejects a module graph escaping the plugin root", async () => {
		const repositoryDirectory = await makeRepository();
		await expect(
			stageLocal(repositoryDirectory, {
				"dist/index.js": 'import { outside } from "../../outside.js";\n',
			}),
		).rejects.toThrow(/outside\.js.*plugin|stay within|escape/i);
	});

	test("rejects a circular module graph with the cycle path", async () => {
		const repositoryDirectory = await makeRepository();
		await expect(
			stageLocal(repositoryDirectory, {
				"dist/index.js": 'import "./a.js";\n',
				"dist/a.js": 'import "./b.js";\n',
				"dist/b.js": 'import "./a.js";\n',
			}),
		).rejects.toThrow(/circular|cycle/i);
	});

	test("rejects a dynamic import that is not statically discoverable", async () => {
		const repositoryDirectory = await makeRepository();
		await expect(
			stageLocal(repositoryDirectory, {
				"dist/index.js": "export const load = (name) => import(name);\n",
			}),
		).rejects.toThrow(/literal|dynamic import/i);
	});

	test("stages percent-encoded relative module names to their physical file", async () => {
		const repositoryDirectory = await makeRepository();
		await stageLocal(repositoryDirectory, {
			"dist/index.js": [
				'import { one } from "./chunk%20one.js";',
				"export const value = one;",
			].join("\n"),
			"dist/chunk one.js": "export const one = 1;\n",
		});
		const stagedDirectory = path.join(repositoryDirectory, "stage/split/dist");
		expect(await readdir(stagedDirectory)).toEqual([
			"chunk one.js",
			"index.js",
		]);
		expect(
			await readFile(path.join(stagedDirectory, "chunk one.js"), "utf8"),
		).toBe("export const one = 1;\n");
	});

	test("dereferences an internal module symlink into the relocated stage", async () => {
		const repositoryDirectory = await makeRepository();
		await makePlugin(
			repositoryDirectory,
			"plugins/plugin-split",
			{
				name: "@rimecut/plugin-split",
				"rimecut-plugin": { id: "split" },
				main: "./dist/index.js",
			},
			{
				"dist/index.js": [
					'import { moved } from "./chunk-link.js";',
					"export const value = moved;",
				].join("\n"),
				"dist/chunks/real.js": "export const moved = 7;\n",
			},
		);
		const pluginDirectory = path.join(
			repositoryDirectory,
			"plugins/plugin-split",
		);
		try {
			await symlink(
				path.join(pluginDirectory, "dist/chunks/real.js"),
				path.join(pluginDirectory, "dist/chunk-link.js"),
			);
		} catch (error) {
			if (["EPERM", "EACCES", "ENOSYS"].includes(error.code)) return;
			throw error;
		}
		const stageDirectory = path.join(repositoryDirectory, "stage");
		await stagePlugins({
			repositoryDirectory,
			stageDirectory,
			pluginDirectories: ["plugins/plugin-split"],
			log: () => {},
		});
		const stagedLink = path.join(stageDirectory, "split/dist/chunk-link.js");
		const stats = await lstat(stagedLink);
		expect(stats.isFile()).toBe(true);
		expect(stats.isSymbolicLink()).toBe(false);
		expect(await readFile(stagedLink, "utf8")).toBe(
			"export const moved = 7;\n",
		);
	});
});

describe("staged module graph boundaries", () => {
	async function makeGraphPlugin(repositoryDirectory, files) {
		await makePlugin(
			repositoryDirectory,
			"plugins/plugin-split",
			{
				name: "@rimecut/plugin-split",
				"rimecut-plugin": { id: "split" },
				main: "./dist/index.js",
			},
			files,
		);
		return repositoryDirectory;
	}

	test("rejects a graph above the module-count boundary", async () => {
		const repositoryDirectory = await makeRepository();
		await makeGraphPlugin(repositoryDirectory, {
			"dist/index.js": [
				'import "./a.js";',
				'import "./b.js";',
				'import "./c.js";',
				'import "./d.js";',
			].join("\n"),
			"dist/a.js": "export const a = 1;\n",
			"dist/b.js": "export const b = 1;\n",
			"dist/c.js": "export const c = 1;\n",
			"dist/d.js": "export const d = 1;\n",
		});
		await expect(
			splitGraph(repositoryDirectory, { maxModuleCount: 3 }),
		).rejects.toThrow(/maximum of 3 modules/i);
	});

	test("rejects a graph above the nesting-depth boundary", async () => {
		const repositoryDirectory = await makeRepository();
		await makeGraphPlugin(repositoryDirectory, {
			"dist/index.js": 'import "./a.js";\n',
			"dist/a.js": 'import "./b.js";\n',
			"dist/b.js": "export const b = 1;\n",
		});
		await expect(
			splitGraph(repositoryDirectory, { maxDepth: 2 }),
		).rejects.toThrow(/maximum depth of 2/i);
	});

	test("rejects a module above the per-module byte boundary", async () => {
		const repositoryDirectory = await makeRepository();
		await makeGraphPlugin(repositoryDirectory, {
			"dist/index.js": `export const value = "${"x".repeat(80)}";\n`,
		});
		await expect(
			splitGraph(repositoryDirectory, { maxModuleBytes: 64 }),
		).rejects.toThrow(/per-module limit is 64/i);
	});

	test("rejects a graph above the total byte boundary", async () => {
		const repositoryDirectory = await makeRepository();
		await makeGraphPlugin(repositoryDirectory, {
			"dist/index.js": 'import "./a.js";\n',
			"dist/a.js": `export const value = "${"x".repeat(80)}";\n`,
		});
		await expect(
			splitGraph(repositoryDirectory, { maxTotalBytes: 64 }),
		).rejects.toThrow(/total source limit of 64/i);
	});

	test("rejects a staged module whose symlink resolves outside the plugin root", async () => {
		const repositoryDirectory = await makeRepository();
		await makeGraphPlugin(repositoryDirectory, {
			"dist/index.js": 'import "./escape.js";\n',
		});
		const pluginDirectory = path.join(
			repositoryDirectory,
			"plugins/plugin-split",
		);
		const outside = path.join(repositoryDirectory, "outside.js");
		await writeFile(outside, "export const outside = 1;\n");
		try {
			await symlink(outside, path.join(pluginDirectory, "dist/escape.js"));
		} catch (error) {
			if (["EPERM", "EACCES", "ENOSYS"].includes(error.code)) return;
			throw error;
		}
		await expect(splitGraph(repositoryDirectory)).rejects.toThrow(
			/symbolic link|outside the plugin root/i,
		);
	});
});
