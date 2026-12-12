import { invokeNative, invokeNativeBinary } from "../tauri/native-plugin";
import { afterEach, describe, expect, test } from "bun:test";
import {
	createStagedModuleGraphUrl,
	pluginEntryRelativePath,
	releaseStagedModuleGraph,
	releaseStagedModuleGraphs,
	type StagedModuleLimits,
} from "./runtime-module-bridge";
import { API_RUNTIME_MODULES } from "./host-runtime-modules";

test("native entry descriptors resolve to bounded relative source paths", () => {
	expect(
		pluginEntryRelativePath(
			"C:\\plugins\\example",
			"C:\\plugins\\example\\dist\\index.js",
		),
	).toBe("dist/index.js");
	expect(() =>
		pluginEntryRelativePath("/plugins/example", "/plugins/other/index.js"),
	).toThrow("outside plugin root");
	expect(() =>
		pluginEntryRelativePath(
			"/plugins/example",
			"/plugins/example/../escape.js",
		),
	).toThrow("safe path");
});

test("API and API React plugin imports share one runtime namespace", () => {
	expect(API_RUNTIME_MODULES["@rimecut/api/react"]).toBe(
		API_RUNTIME_MODULES["@rimecut/api"],
	);
});

test("adaptive panorama binary invoke is exported by the native host runtime", async () => {
	const runtime = await import("./native-host-runtime");
	expect(runtime.invokeNativeBinary).toBe(invokeNativeBinary);
});

test("native tracking invoke is exported by the native host runtime", async () => {
	const runtime = await import("./native-host-runtime");
	expect(runtime.invokeNative).toBe(invokeNative);
});

const splitRoot = "/plugins/split";
const splitEntryPath = `${splitRoot}/dist/index.js`;

function splitOptions(
	files: Record<string, string>,
	limits?: Partial<StagedModuleLimits>,
) {
	return {
		rootPath: splitRoot,
		entryPath: splitEntryPath,
		entrySource: files["dist/index.js"] ?? "",
		modules: {
			"test-host": {
				hostLabel: "host-runtime",
				readHost: () => 7,
			},
		},
		limits,
		loadSource: async (relativePath: string) => {
			const source = files[relativePath];
			if (source === undefined) {
				throw new Error(`missing staged module ${relativePath}`);
			}
			return source;
		},
		resolveAssetUrl: (relativePath: string) =>
			`asset:///plugins/split/${relativePath}`,
	};
}

afterEach(() => {
	releaseStagedModuleGraphs();
});

describe("staged split module graph", () => {
	test("loads a transitive split graph with shared live state, host imports, and lazy imports", async () => {
		const files = {
			"dist/index.js": [
				'import { count, increment } from "./chunks/shared.js";',
				'import { readView } from "./chunks/view.js";',
				'import { hostLabel } from "test-host";',
				"export const entryCount = () => count;",
				"export const bump = increment;",
				"export const viewCount = readView;",
				"export const host = hostLabel;",
				"export const assetUrl = import.meta.url;",
				'export const loadRuntime = () => import("./runtime.js");',
			].join("\n"),
			"dist/chunks/shared.js": [
				"export let count = 0;",
				"export const increment = () => { count += 1; };",
				"export const readShared = () => count;",
			].join("\n"),
			"dist/chunks/view.js": [
				'import { readShared } from "./shared.js";',
				"export const readView = readShared;",
			].join("\n"),
			"dist/runtime.js": [
				'import { increment, readShared } from "./chunks/shared.js";',
				'import { readHost } from "test-host";',
				"export const runtimeCount = readShared;",
				"export const bumpFromRuntime = increment;",
				"export const hostValue = readHost();",
				"export const runtimeUrl = import.meta.url;",
			].join("\n"),
		};
		const url = await createStagedModuleGraphUrl(splitOptions(files));
		const entry = await import(url);

		expect(entry.assetUrl).toBe("asset:///plugins/split/dist/index.js");
		expect(entry.host).toBe("host-runtime");
		expect(entry.entryCount()).toBe(0);
		entry.bump();
		expect(entry.entryCount()).toBe(1);
		expect(entry.viewCount()).toBe(1);

		const runtime = await entry.loadRuntime();
		expect(runtime.runtimeCount()).toBe(1);
		expect(runtime.hostValue).toBe(7);
		expect(runtime.runtimeUrl).toBe("asset:///plugins/split/dist/runtime.js");
		runtime.bumpFromRuntime();
		expect(entry.entryCount()).toBe(2);
		expect(entry.viewCount()).toBe(2);
	});

	test("preserves one module instance across a diamond import", async () => {
		const files = {
			"dist/index.js": [
				'import { left } from "./left.js";',
				'import { right } from "./right.js";',
				"export const value = left + right;",
			].join("\n"),
			"dist/left.js": 'export { shared as left } from "./shared.js";\n',
			"dist/right.js": 'export { shared as right } from "./shared.js";\n',
			"dist/shared.js": "export const shared = 4;\n",
		};
		const url = await createStagedModuleGraphUrl(splitOptions(files));
		const entry = await import(url);
		expect(entry.value).toBe(8);
	});

	test("rejects an unknown bare import with the importing module and specifier", async () => {
		const files = {
			"dist/index.js":
				'import value from "unknown-package";\nexport default value;\n',
		};
		await expect(
			createStagedModuleGraphUrl(splitOptions(files)),
		).rejects.toThrow(
			/unknown-package.*HOST_RUNTIME_MODULES|HOST_RUNTIME_MODULES.*unknown-package/,
		);
	});

	test("rejects a missing transitive module with its path", async () => {
		const files = {
			"dist/index.js": 'import "./chunks/missing.js";\n',
		};
		await expect(
			createStagedModuleGraphUrl(splitOptions(files)),
		).rejects.toThrow(/chunks\/missing\.js/);
	});

	test("rejects a relative import escaping the plugin root", async () => {
		const files = {
			"dist/index.js": 'import "../../outside.js";\n',
		};
		await expect(
			createStagedModuleGraphUrl(splitOptions(files)),
		).rejects.toThrow(
			/outside\.js.*(plugin root|escape|within)|(plugin root|escape|within).*outside\.js/i,
		);
	});

	test("rejects a circular graph with the module path", async () => {
		const files = {
			"dist/index.js": 'import "./a.js";\n',
			"dist/a.js": 'import "./b.js";\n',
			"dist/b.js": 'import "./a.js";\n',
		};
		await expect(
			createStagedModuleGraphUrl(splitOptions(files)),
		).rejects.toThrow(/circular|cycle/i);
	});

	test("rejects a dynamic import whose specifier is not a literal", async () => {
		const files = {
			"dist/index.js": "export const load = (name) => import(name);\n",
		};
		await expect(
			createStagedModuleGraphUrl(splitOptions(files)),
		).rejects.toThrow(/literal|dynamic import/i);
	});

	test("rewrites literal new URL assets against encoded one-segment asset bases", async () => {
		const files = {
			"dist/index.js": [
				'export const assetHref = new URL("assets/payload.wasm", import.meta.url).href;',
				'export const relativeHref = new URL("./assets/data.bin?v=1#part", import.meta.url).href;',
				"export const metaUrl = import.meta.url;",
			].join("\n"),
		};
		const encodedAssetUrl = (relativePath: string) =>
			`http://asset.localhost/${encodeURIComponent(`${splitRoot}/${relativePath}`)}`;
		const url = await createStagedModuleGraphUrl({
			...splitOptions(files),
			resolveAssetUrl: encodedAssetUrl,
		});
		const entry = await import(url);
		expect(entry.metaUrl).toBe(encodedAssetUrl("dist/index.js"));
		expect(entry.assetHref).toBe(encodedAssetUrl("dist/assets/payload.wasm"));
		expect(entry.relativeHref).toBe(
			`${encodedAssetUrl("dist/assets/data.bin")}?v=1#part`,
		);
	});

	test("rejects nonliteral or escaping new URL asset paths", async () => {
		await expect(
			createStagedModuleGraphUrl(
				splitOptions({
					"dist/index.js":
						"export const load = (name) => new URL(name, import.meta.url);\n",
				}),
			),
		).rejects.toThrow(/nonliteral asset path/i);
		await expect(
			createStagedModuleGraphUrl(
				splitOptions({
					"dist/index.js":
						'export const asset = new URL("../../outside.wasm", import.meta.url);\n',
				}),
			),
		).rejects.toThrow(/escapes the plugin root/i);
	});

	test("releases only the selected graph blob URLs", async () => {
		const files = {
			"dist/index.js": 'import "./a.js";\nexport const value = 1;\n',
			"dist/a.js": "export const a = 1;\n",
		};
		const firstUrl = await createStagedModuleGraphUrl(splitOptions(files));
		const secondUrl = await createStagedModuleGraphUrl(splitOptions(files));
		expect(firstUrl).not.toBe(secondUrl);
		const revoked: string[] = [];
		const revokeObjectUrl = URL.revokeObjectURL;
		URL.revokeObjectURL = (url) => {
			revoked.push(url);
			revokeObjectUrl(url);
		};
		try {
			releaseStagedModuleGraph(firstUrl);
			expect(revoked).toContain(firstUrl);
			expect(revoked).not.toContain(secondUrl);
			const entry = await import(secondUrl);
			expect(entry.value).toBe(1);
		} finally {
			URL.revokeObjectURL = revokeObjectUrl;
		}
	});

	test("releases a graph after its module import rejects", async () => {
		const files = {
			"dist/index.js": 'throw new Error("graph import failed");\n',
		};
		const url = await createStagedModuleGraphUrl(splitOptions(files));
		const revoked: string[] = [];
		const revokeObjectUrl = URL.revokeObjectURL;
		URL.revokeObjectURL = (target) => {
			revoked.push(target);
			revokeObjectUrl(target);
		};
		try {
			await expect(import(url)).rejects.toThrow("graph import failed");
			releaseStagedModuleGraph(url);
			expect(revoked).toContain(url);
		} finally {
			URL.revokeObjectURL = revokeObjectUrl;
		}
	});

	test("rejects a graph above the module-count boundary", async () => {
		const files: Record<string, string> = {
			"dist/index.js": [
				'import "./a.js";',
				'import "./b.js";',
				'import "./c.js";',
				'import "./d.js";',
			].join("\n"),
		};
		for (const name of ["a", "b", "c", "d"]) {
			files[`dist/${name}.js`] = `export const ${name} = 1;\n`;
		}
		await expect(
			createStagedModuleGraphUrl(splitOptions(files, { maxModuleCount: 3 })),
		).rejects.toThrow(/maximum of 3 modules/i);
	});

	test("rejects a graph above the nesting-depth boundary", async () => {
		const files = {
			"dist/index.js": 'import "./a.js";\n',
			"dist/a.js": 'import "./b.js";\n',
			"dist/b.js": "export const b = 1;\n",
		};
		await expect(
			createStagedModuleGraphUrl(splitOptions(files, { maxDepth: 2 })),
		).rejects.toThrow(/maximum depth of 2/i);
	});

	test("rejects a module above the per-module byte boundary", async () => {
		const files = {
			"dist/index.js": `export const value = "${"x".repeat(80)}";\n`,
		};
		await expect(
			createStagedModuleGraphUrl(splitOptions(files, { maxModuleBytes: 64 })),
		).rejects.toThrow(/per-module limit is 64/i);
	});

	test("rejects a graph above the total byte boundary", async () => {
		const files = {
			"dist/index.js": 'import "./a.js";\n',
			"dist/a.js": `export const value = "${"x".repeat(80)}";\n`,
		};
		await expect(
			createStagedModuleGraphUrl(splitOptions(files, { maxTotalBytes: 64 })),
		).rejects.toThrow(/total source limit of 64/i);
	});

	test("revokes blob URLs created before a graph build failure", async () => {
		const files = {
			"dist/index.js": ['import "./a.js";', 'import "unknown-package";'].join(
				"\n",
			),
			"dist/a.js": "export const a = 1;\n",
		};
		const created: string[] = [];
		const revoked: string[] = [];
		const createObjectUrl = URL.createObjectURL;
		const revokeObjectUrl = URL.revokeObjectURL;
		URL.createObjectURL = (blob) => {
			const url = createObjectUrl(blob);
			created.push(url);
			return url;
		};
		URL.revokeObjectURL = (url) => {
			revoked.push(url);
			revokeObjectUrl(url);
		};
		try {
			await expect(
				createStagedModuleGraphUrl(splitOptions(files)),
			).rejects.toThrow(/unknown-package/);
			expect(created.length).toBeGreaterThan(0);
			expect(revoked).toEqual(created);
		} finally {
			URL.createObjectURL = createObjectUrl;
			URL.revokeObjectURL = revokeObjectUrl;
		}
	});
});
