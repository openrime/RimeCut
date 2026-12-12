import { expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const entries = [
	"rimeagent",
	"rimeagent/backends/vercel",
	"rimeagent/adapters/web",
];

test("hosts pin the same public agent Git revision without vendored source", () => {
	const manifests = ["web", "tauri"].map((host) =>
		JSON.parse(readFileSync(join(root, "apps", host, "package.json"), "utf8")),
	);
	const dependency = manifests[0].dependencies.rimeagent;
	expect(dependency).toMatch(
		/^git\+https:\/\/github\.com\/openrime\/rimeagent\.git#[0-9a-f]{40}$/,
	);
	expect(manifests[1].dependencies.rimeagent).toBe(dependency);
	const lock = readFileSync(join(root, "bun.lock"), "utf8");
	expect(lock).toContain(dependency);
	expect(lock).not.toContain("rimeagent@workspace:");
	expect(existsSync(join(root, "packages/rimeagent/package.json"))).toBe(false);
});

test("Web and Tauri resolve the same installed agent source without dist", () => {
	for (const entry of entries) {
		const web = realpathSync(Bun.resolveSync(entry, `${root}/apps/web`));
		const tauri = realpathSync(Bun.resolveSync(entry, `${root}/apps/tauri`));
		expect(web).toBe(tauri);
		expect(web.replaceAll("\\", "/")).toContain("/node_modules/");
		expect(web).toEndWith(".ts");
	}
});

for (const host of ["web", "tauri"]) {
	test(`${host} bundles all agent public entry points for the browser`, async () => {
		const result = await build({
			stdin: {
				contents: entries
					.map((entry) => `export * from "${entry}";`)
					.join("\n"),
				resolveDir: `${root}/apps/${host}`,
				loader: "ts",
			},
			bundle: true,
			platform: "browser",
			format: "esm",
			write: false,
			metafile: true,
		});
		expect(result.errors).toEqual([]);
		expect(result.outputFiles[0].contents.length).toBeGreaterThan(0);
		const inputs = Object.keys(result.metafile.inputs).map((p) =>
			p.replaceAll("\\", "/"),
		);
		const engineRoot = dirname(
			dirname(
				realpathSync(Bun.resolveSync("rimeagent", `${root}/apps/${host}`)),
			),
		).replaceAll("\\", "/");
		for (const source of [
			"index.ts",
			"adapters/vercel.ts",
			"adapters/indexeddb.ts",
		]) {
			expect(inputs.some((p) => p.endsWith(`rimeagent/src/${source}`))).toBe(
				true,
			);
		}
		expect(existsSync(join(engineRoot, "dist"))).toBe(false);
		expect(inputs.some((p) => p.includes("rimeagent/dist/"))).toBe(false);
	});
}
