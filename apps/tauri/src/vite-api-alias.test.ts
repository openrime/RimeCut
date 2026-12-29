import { afterAll, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import path from "node:path";
import { createServer, type ViteDevServer } from "vite";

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
