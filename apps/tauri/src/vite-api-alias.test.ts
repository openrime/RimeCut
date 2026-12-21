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
	}, 15_000);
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
