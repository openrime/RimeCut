import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkAdaptivePanoProductionBoundary } from "./check-adaptive_pano-production-boundary.mjs";

const temporaryDirectories = [];

afterEach(async () => {
	await Promise.all(
		temporaryDirectories
			.splice(0)
			.map((directory) => rm(directory, { recursive: true, force: true })),
	);
});

async function fixture(files) {
	const root = await mkdtemp(path.join(tmpdir(), "adaptive_pano-boundary-"));
	temporaryDirectories.push(root);
	for (const [relativePath, contents] of Object.entries(files)) {
		const filePath = path.join(root, relativePath);
		await mkdir(path.dirname(filePath), { recursive: true });
		await writeFile(filePath, contents);
	}
	return root;
}

const cleanFiles = {
	"package.json": JSON.stringify({ workspaces: ["apps/*", "packages/*"] }),
	"Cargo.toml": '[workspace]\nmembers = ["rust/crates/*"]\n',
	"apps/web/src/index.ts": "export const core = true;\n",
	"apps/tauri/src-tauri/Cargo.toml": '[dependencies]\nserde = "1"\n',
	"packages/plugin-panorama/package.json": JSON.stringify({
		files: ["dist"],
		exports: { ".": "./dist/index.js" },
	}),
	"packages/plugin-panorama/src/index.ts":
		"export const panorama = true;\n",
};

describe("Adaptive Panorama production boundary", () => {
	test("accepts plugin-owned Adaptive Panorama with a premium-free public core", async () => {
		const root = await fixture(cleanFiles);
		await expect(
			checkAdaptivePanoProductionBoundary({ root }),
		).resolves.toEqual({
			productionFilesChecked: 2,
		});
	});

	test("rejects retired ownership and aggregate premium WASM paths", async () => {
		const root = await fixture({
			...cleanFiles,
			"premium/rust/crates/pano-controlpts/src/lib.rs": "pub fn old() {}\n",
			"premium/packages/wasm-premium/package.json": "{}\n",
		});
		await expect(checkAdaptivePanoProductionBoundary({ root })).rejects.toThrow(
			"Retired Adaptive Panorama ownership path",
		);
	});

	test("rejects public dependencies on premium and legacy Adaptive imports", async () => {
		const root = await fixture({
			...cleanFiles,
			"apps/web/src/index.ts":
				'import "../../../premium/packages/plugin-panorama/src";\n',
			"packages/plugin-panorama/src/consumer.ts":
				'import "./adaptive-stitch-pipeline";\n',
		});
		await expect(checkAdaptivePanoProductionBoundary({ root })).rejects.toThrow(
			"Public production code references premium",
		);
	});

	test("rejects dedicated Adaptive Panorama Tauri commands and archived exports", async () => {
		const root = await fixture({
			...cleanFiles,
			"apps/tauri/src-tauri/src/lib.rs":
				"fn solve_controlpts() { invoke_controlpts_solver(); }\n",
			"packages/plugin-panorama/package.json": JSON.stringify({
				files: ["dist", "archive"],
				exports: { "./adaptive-legacy": "./archive/index.js" },
			}),
		});
		await expect(checkAdaptivePanoProductionBoundary({ root })).rejects.toThrow(
			"Dedicated Adaptive Panorama Tauri command",
		);
	});
});
