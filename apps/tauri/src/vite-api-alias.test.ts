import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build, createServer, type ViteDevServer } from "vite";

let server: ViteDevServer | null = null;

afterAll(async () => {
	const { promise: timeout, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, 4000);
	await Promise.race([server?.close() ?? Promise.resolve(), timeout]);
});

describe("Tauri Vite @rimecut/api source aliases", () => {
	test("resolves the locked Mediabunny runtime with CustomSource", async () => {
		const appRequire = createRequire(
			path.resolve(import.meta.dir, "../package.json"),
		);
		const packageJson = (await Bun.file(
			appRequire.resolve("mediabunny/package.json"),
		).json()) as { version: string };
		const mediabunny = appRequire("mediabunny") as Record<string, unknown>;

		expect(packageJson.version).toBe("1.66.2");
		expect(mediabunny.CustomSource).toBeDefined();
	});

	test("does not resolve Mediabunny through a workspace-only legacy version", async () => {
		const appRequire = createRequire(
			path.resolve(import.meta.dir, "../package.json"),
		);
		const automationPackage = (await Bun.file(
			path.resolve(
				import.meta.dir,
				"../../../tests/ui_automation/package.json",
			),
		).json()) as { devDependencies: Record<string, string> };

		expect(automationPackage.devDependencies.mediabunny).toBe("1.66.2");
		expect(
			(appRequire("mediabunny") as Record<string, unknown>).CustomSource,
		).toBeDefined();
	});

	test("resolves public API entrypoints to their source files", async () => {
		const root = path.resolve(import.meta.dir, "..");
		server = await createServer({
			root,
			configFile: path.join(root, "vite.config.ts"),
			logLevel: "silent",
			server: { middlewareMode: true },
		});

		const expected = new Map([
			["@rimecut/api", "packages/api/src/index.ts"],
			["@rimecut/api/shared", "packages/api/src/shared.ts"],
			["@rimecut/api/plugin", "packages/api/src/plugin.ts"],
			["@rimecut/native-host", "apps/tauri/src/plugins/native-host-runtime.ts"],
			["@rimecut/api/headless", "packages/api/src/headless/index.ts"],
			["@rimecut/api/headless/host", "packages/api/src/headless/host/index.ts"],
		]);
		const uploadEntrypoint = await server.pluginContainer.resolveId(
			"@/hooks/use-file-upload",
		);
		expect(uploadEntrypoint?.id.replaceAll("\\\\", "/")).toEndWith(
			"apps/web/src/hooks/use-file-upload.ts",
		);
		const uploadSource = await server.pluginContainer.resolveId(
			"@/lib/media/file-upload-source",
			uploadEntrypoint?.id,
		);
		expect(uploadSource?.id.replaceAll("\\\\", "/")).toEndWith(
			"apps/tauri/src/shims/native-file-upload.ts",
		);
		const networkSource = await server.pluginContainer.resolveId(
			"@/lib/media/network-source",
			uploadEntrypoint?.id,
		);
		expect(networkSource?.id.replaceAll("\\\\", "/")).toEndWith(
			"apps/tauri/src/shims/native-network-source.ts",
		);
		const webSearchHost = await server.pluginContainer.resolveId(
			"@/lib/ai/web-search-host",
			uploadEntrypoint?.id,
		);
		expect(webSearchHost?.id.replaceAll("\\\\", "/")).toEndWith(
			"apps/tauri/src/shims/web-search-host.ts",
		);
		const uploadInteraction = await server.pluginContainer.resolveId(
			"@/hooks/file-upload-interactions",
		);
		expect(uploadInteraction?.id.replaceAll("\\\\", "/")).toEndWith(
			"apps/web/src/hooks/file-upload-interactions.ts",
		);
		for (const [specifier, suffix] of expected) {
			const resolved = await server.pluginContainer.resolveId(specifier);
			expect(resolved?.id.replaceAll("\\", "/")).toEndWith(suffix);
		}
		const capturePath = path.resolve(
			root,
			"../web/src/services/video-cache/service.ts",
		);
		const capture = await server.transformRequest(
			`/@fs/${capturePath.replaceAll("\\", "/")}`,
		);
		expect(capture?.code).toContain("/src/shims/native-media-input-source.ts");

		const runtimeVideoCacheShim = await server.pluginContainer.resolveId(
			"@/services/video-cache/service",
		);
		expect(runtimeVideoCacheShim?.id.replaceAll("\\", "/")).toEndWith(
			"apps/tauri/src/shims/runtime-video-cache.ts",
		);
		const transformedRuntimeShim = await server.transformRequest(
			`/@fs/${runtimeVideoCacheShim?.id.replaceAll("\\", "/")}`,
		);
		expect(transformedRuntimeShim?.code).toContain("VideoCache");

		const workerExporterPath = path.resolve(
			root,
			"../web/src/lib/headless/worker-exporter.ts",
		);
		const transformedWorkerExporter = await server.transformRequest(
			`/@fs/${workerExporterPath.replaceAll("\\", "/")}`,
		);
		expect(transformedWorkerExporter?.code).toContain(
			"/web/src/services/video-cache/service.ts",
		);
		expect(transformedWorkerExporter?.code).not.toContain(
			"/src/shims/runtime-video-cache.ts",
		);
	}, 15_000);

	test("deduplicates react and react-dom singletons across external RIMECUT_PLUGIN_CANDIDATES production builds", async () => {
		const tauriRoot = path.resolve(import.meta.dir, "..");
		const externalRoot = await mkdtemp(
			path.join(tmpdir(), "rimecut-external-plugin-react-"),
		);
		const previousCandidates = process.env.RIMECUT_PLUGIN_CANDIDATES;

		try {
			const duplicateReactDir = path.join(
				externalRoot,
				"node_modules",
				"react",
			);
			const duplicateReactDomDir = path.join(
				externalRoot,
				"node_modules",
				"react-dom",
			);
			const externalPluginDistDir = path.join(
				externalRoot,
				"packages",
				"external-status-plugin",
				"dist",
			);
			await mkdir(duplicateReactDir, { recursive: true });
			await mkdir(duplicateReactDomDir, { recursive: true });
			await mkdir(externalPluginDistDir, { recursive: true });

			await writeFile(
				path.join(duplicateReactDir, "package.json"),
				JSON.stringify({
					name: "react",
					version: "19.2.99-duplicate-fixture",
					type: "module",
					exports: {
						".": "./index.js",
						"./jsx-runtime": "./jsx-runtime.js",
					},
				}),
			);
			await writeFile(
				path.join(duplicateReactDir, "index.js"),
				[
					'export const version = "19.2.99-duplicate-fixture";',
					"const unmountedDispatcher = { current: null };",
					"export function useSyncExternalStore(subscribe, getSnapshot) {",
					"  return unmountedDispatcher.current.useSyncExternalStore(subscribe, getSnapshot);",
					"}",
					"export function createElement(type, props, ...children) {",
					"  return { type, props, children, duplicateReact: true };",
					"}",
				].join("\n"),
			);
			await writeFile(
				path.join(duplicateReactDir, "jsx-runtime.js"),
				'export function jsx() { throw new Error("duplicate external jsx-runtime bundled"); }\n',
			);

			await writeFile(
				path.join(duplicateReactDomDir, "package.json"),
				JSON.stringify({
					name: "react-dom",
					version: "19.2.99-duplicate-fixture",
					type: "module",
					exports: {
						".": "./index.js",
						"./client": "./client.js",
					},
				}),
			);
			await writeFile(
				path.join(duplicateReactDomDir, "index.js"),
				'export function createPortal() { throw new Error("duplicate external react-dom bundled"); }\n',
			);
			await writeFile(
				path.join(duplicateReactDomDir, "client.js"),
				'export function createRoot() { throw new Error("duplicate external react-dom/client bundled"); }\n',
			);

			await writeFile(
				path.join(externalPluginDistDir, "index.js"),
				[
					'import { createElement, useSyncExternalStore } from "react";',
					'import { jsx } from "react/jsx-runtime";',
					'import { createPortal } from "react-dom";',
					'import { createRoot } from "react-dom/client";',
					"function ExternalStatusItem() {",
					"  const snapshot = useSyncExternalStore(",
					"    () => () => {},",
					'    () => "external-store-ready",',
					'    () => "external-store-ready",',
					"  );",
					'  return jsx("span", {',
					'    "data-portal": typeof createPortal,',
					'    "data-root": typeof createRoot,',
					"    children: snapshot,",
					"  });",
					"}",
					"export default {",
					'  id: "org.example.external-status",',
					'  name: "External Status Fixture",',
					"  getHandlers: () => [",
					"    {",
					'      featureId: "org.example.external-status",',
					'      point: "ui.statusBar",',
					"      handle: () => createElement(ExternalStatusItem),",
					"    },",
					"  ],",
					"};",
				].join("\n"),
			);

			const externalCandidatesPath = path.join(
				externalRoot,
				"plugin-candidates.ts",
			);
			await writeFile(
				externalCandidatesPath,
				[
					"export const PLUGIN_CANDIDATES = [",
					"  {",
					'    manifest: { id: "org.example.external-status", type: "content", apiVersion: "^0.5.0" },',
					'    load: async () => (await import("./packages/external-status-plugin/dist/index.js")).default,',
					'    source: "external:org.example.external-status",',
					"  },",
					"];",
				].join("\n"),
			);

			process.env.RIMECUT_PLUGIN_CANDIDATES = externalCandidatesPath;
			const outDir = path.join(externalRoot, "dist");
			const virtualEntry = path.join(
				tauriRoot,
				"__external_plugin_react_dedupe_entry__.ts",
			);
			const resolvedReactModules: string[] = [];

			await build({
				root: tauriRoot,
				configFile: path.join(tauriRoot, "vite.config.ts"),
				logLevel: "silent",
				plugins: [
					{
						name: "virtual-external-plugin-react-dedupe-entry",
						resolveId(id) {
							return id === virtualEntry ? virtualEntry : null;
						},
						load(id) {
							if (id !== virtualEntry) return null;
							return [
								'import { renderToStaticMarkup } from "react-dom/server.browser";',
								'import { PLUGIN_CANDIDATES } from "rimecut-plugin-candidates";',
								"export async function renderExternalStatusBar() {",
								"  const mod = await PLUGIN_CANDIDATES[0].load();",
								"  const handler = mod.getHandlers()[0];",
								"  return renderToStaticMarkup(handler.handle(undefined));",
								"}",
							].join("\n");
						},
						moduleParsed(info) {
							const normalized = info.id
								.replace(/^\0/, "")
								.replace(/\?.*$/, "")
								.replaceAll("\\", "/");
							if (/\/node_modules\/react(?:-dom)?\//.test(normalized)) {
								resolvedReactModules.push(normalized);
							}
						},
					},
				],
				build: {
					outDir,
					emptyOutDir: true,
					minify: false,
					copyPublicDir: false,
					lib: {
						entry: virtualEntry,
						formats: ["es"],
						fileName: () => "entry.mjs",
					},
				},
			});

			const normalizedExternalRoot = externalRoot.replaceAll("\\", "/");
			expect(resolvedReactModules.length).toBeGreaterThan(0);
			expect(
				resolvedReactModules.filter((id) =>
					id.startsWith(normalizedExternalRoot),
				),
			).toEqual([]);

			for (const entryName of await readdir(outDir)) {
				if (!entryName.endsWith(".js") && !entryName.endsWith(".mjs")) continue;
				const chunkText = await Bun.file(path.join(outDir, entryName)).text();
				expect(chunkText).not.toContain("19.2.99-duplicate-fixture");
			}

			const built = (await import(
				pathToFileURL(path.join(outDir, "entry.mjs")).href
			)) as { renderExternalStatusBar: () => Promise<string> };
			expect(await built.renderExternalStatusBar()).toBe(
				'<span data-portal="function" data-root="function">external-store-ready</span>',
			);
		} finally {
			if (previousCandidates === undefined) {
				delete process.env.RIMECUT_PLUGIN_CANDIDATES;
			} else {
				process.env.RIMECUT_PLUGIN_CANDIDATES = previousCandidates;
			}
			await rm(externalRoot, { recursive: true, force: true });
		}
	}, 30_000);
});

function collectDeclaredValueExports(source: string): string[] {
	const names = new Set<string>();
	for (const match of source.matchAll(
		/export\s+(?:async\s+)?(?:function|class|const|let|var|enum)\s+([A-Za-z0-9_$]+)/g,
	)) {
		names.add(match[1]);
	}
	if (/export\s+default\b/.test(source)) {
		names.add("default");
	}
	for (const match of source.matchAll(/export\s*\{([^}]+)\}/g)) {
		if (/^export\s+type\s*\{/.test(match[0])) continue;
		for (const part of match[1].split(",")) {
			const trimmed = part.trim();
			if (!trimmed || /^type\s+/.test(trimmed)) continue;
			const aliased = trimmed.match(/\bas\s+([A-Za-z0-9_$]+)$/);
			names.add(aliased ? aliased[1] : trimmed);
		}
	}
	return [...names].sort();
}

test("Tauri @/ service shims preserve all value exports of their Web modules", async () => {
	const tauriRoot = path.resolve(import.meta.dir, "..");
	const webSrcRoot = path.resolve(tauriRoot, "../web/src");
	const viteConfigSource = await Bun.file(
		path.join(tauriRoot, "vite.config.ts"),
	).text();
	const aliasPattern =
		/find:\s*"(@\/[^"]+)"[\s,]+replacement:\s*path\.resolve\([\s\n]*__dirname,[\s\n]*"([^"]+)"[\s\n,]*\)/g;
	const mismatches: string[] = [];
	let pairedCount = 0;

	for (const match of viteConfigSource.matchAll(aliasPattern)) {
		const [, specifier, shimRelativePath] = match;
		const shimFile = Bun.file(path.join(tauriRoot, shimRelativePath));
		if (!(await shimFile.exists())) {
			mismatches.push(`${specifier}: missing Tauri shim ${shimRelativePath}`);
			continue;
		}
		const webBase = path.join(webSrcRoot, specifier.slice(2));
		const webCandidates = [
			`${webBase}.ts`,
			`${webBase}.tsx`,
			path.join(webBase, "index.ts"),
			path.join(webBase, "index.tsx"),
		];
		let webSource: string | null = null;
		for (const candidate of webCandidates) {
			const file = Bun.file(candidate);
			if (await file.exists()) {
				webSource = await file.text();
				break;
			}
		}
		// Tauri-only shims without a corresponding apps/web/src file have no Web surface to shadow.
		if (webSource === null) continue;
		pairedCount += 1;
		const webExports = collectDeclaredValueExports(webSource);
		const shimExports = collectDeclaredValueExports(await shimFile.text());
		const missing = webExports.filter((name) => !shimExports.includes(name));
		if (missing.length > 0) {
			mismatches.push(
				`${specifier} (${shimRelativePath}) missing exports: ${missing.join(", ")}`,
			);
		}
	}

	expect(pairedCount).toBeGreaterThanOrEqual(14);
	expect(mismatches).toEqual([]);
});

test("web modules import the input-source seam by its @/ specifier", async () => {
	// The Tauri build aliases the exact specifier "@/lib/media/input-source"
	// to the native shim. A relative import (./input-source) silently
	// resolves to the web-only adapter in Tauri and breaks every
	// path-backed source at runtime — this exact bug shipped the
	// audio-metadata probe with the web adapter. `input-source` is a
	// unique module name in this repository, so any relative specifier
	// ending in it is an offender.
	const roots = [
		path.resolve(import.meta.dir, "../../web/src"),
		path.resolve(import.meta.dir, "../../../packages"),
	];
	const pattern = /from "\.[^"]*\/(input-source|network-source)"/;
	const offenders: string[] = [];
	for (const root of roots) {
		for (const file of new Bun.Glob("**/*.{ts,tsx}").scanSync({
			cwd: root,
		})) {
			if (file.includes("__tests__") || file.includes("shims/")) continue;
			const source = await Bun.file(path.join(root, file)).text();
			const match = source.match(pattern);
			if (match) offenders.push(`${file}: ${match[0]}`);
		}
	}
	expect(offenders).toEqual([]);
}, 30_000);
