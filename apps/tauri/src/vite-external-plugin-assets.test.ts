import { afterAll, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer as createPortProbe } from "node:net";
import path from "node:path";
import { createServer, type ViteDevServer } from "vite";

let server: ViteDevServer | undefined;
afterAll(async () => {
	await server?.close();
});

test("Tauri Vite serves only declared external plugin assets", async () => {
	// Vite treats port 0 as its default port; reserve a real ephemeral port so
	// concurrent editor/dev processes cannot enter Bun's retry-listen path.
	const probe = createPortProbe();
	await new Promise<void>((resolve, reject) => {
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", resolve);
	});
	const address = probe.address();
	if (!address || typeof address === "string")
		throw new Error("Missing ephemeral port");
	const port = address.port;
	await new Promise<void>((resolve, reject) =>
		probe.close((error) => (error ? reject(error) : resolve())),
	);
	const externalRoot = await mkdtemp(path.join(tmpdir(), "rimecut-plugin-"));
	const original = process.env.RIMECUT_PLUGIN_CANDIDATES;
	const oldAssetDir = process.env.RIMECUT_PLUGIN_ASSET_DIR;
	try {
		const candidate = path.join(externalRoot, "plugin-candidates.ts");
		const assetDir = path.join(externalRoot, "dist");
		const binary = path.join(assetDir, "plugin.wasm");
		const privateFile = path.join(externalRoot, "private.txt");
		await mkdir(assetDir);
		await writeFile(candidate, "export const PLUGIN_CANDIDATES = [];\n");
		await writeFile(binary, new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
		await writeFile(privateFile, "not a plugin asset");
		await writeFile(path.join(assetDir, "secret.wasm"), "not public");
		process.env.RIMECUT_PLUGIN_CANDIDATES = candidate;
		process.env.RIMECUT_PLUGIN_ASSET_DIR = assetDir;
		server = await createServer({
			root: path.resolve(import.meta.dir, ".."),
			configFile: path.resolve(import.meta.dir, "../vite.config.ts"),
			logLevel: "silent",
			server: {
				port,
				host: "127.0.0.1",
				strictPort: true,
				fs: { deny: ["**/secret.wasm"] },
			},
		});
		await server.listen();
		const base = server.resolvedUrls?.local[0];
		if (!base) throw new Error("Vite server did not publish a local URL");
		const url = new URL(`/@fs/${binary.replaceAll("\\", "/")}`, base);
		const response = await fetch(url);
		expect(response.status).toBe(200);
		expect(WebAssembly.validate(await response.arrayBuffer())).toBe(true);
		expect(response.headers.get("content-type")).toBe("application/wasm");
		const head = await fetch(url, { method: "HEAD" });
		expect(head.status).toBe(200);
		expect(head.headers.get("content-length")).toBe("8");
		expect((await head.arrayBuffer()).byteLength).toBe(0);
		const deniedUrl = new URL(
			`/@fs/${path.join(assetDir, "secret.wasm").replaceAll("\\", "/")}`,
			base,
		);
		expect((await fetch(deniedUrl)).status).toBe(403);
		const privateUrl = new URL(
			`/@fs/${privateFile.replaceAll("\\", "/")}`,
			base,
		);
		expect((await fetch(privateUrl)).status).toBe(403);
	} finally {
		await server?.close();
		server = undefined;
		if (original === undefined) delete process.env.RIMECUT_PLUGIN_CANDIDATES;
		else process.env.RIMECUT_PLUGIN_CANDIDATES = original;
		if (oldAssetDir === undefined) delete process.env.RIMECUT_PLUGIN_ASSET_DIR;
		else process.env.RIMECUT_PLUGIN_ASSET_DIR = oldAssetDir;
		await rm(externalRoot, { recursive: true, force: true });
	}
}, 20_000);
