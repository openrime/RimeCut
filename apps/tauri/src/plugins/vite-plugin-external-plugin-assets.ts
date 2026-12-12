import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { isFileServingAllowed } from "vite";
import type { Plugin } from "vite";

export function configuredAssetRoots(
	env: NodeJS.ProcessEnv = process.env,
): readonly string[] {
	const roots = [
		...(env.RIMECUT_PLUGIN_ASSET_DIRS?.split(path.delimiter) ?? []),
		...(env.RIMECUT_PLUGIN_ASSET_DIR ? [env.RIMECUT_PLUGIN_ASSET_DIR] : []),
	].filter(Boolean);
	return [...new Set(roots.map((root) => path.resolve(root)))];
}

export function isWithinAssetRoot(
	file: string,
	roots: readonly string[],
): boolean {
	return roots.some((root) => {
		const relative = path.relative(root, file);
		return !relative.startsWith("..") && !path.isAbsolute(relative);
	});
}

// Vite's Windows raw-file server strips the drive letter before resolving WASM.
export function externalPluginAssetsPlugin(): Plugin {
	return {
		name: "external-plugin-assets-dev-serve",
		configureServer(server) {
			const assetRoots = configuredAssetRoots();
			if (process.platform !== "win32" || assetRoots.length === 0) return;
			server.middlewares.use((req, res, next) => {
				if (req.method !== "GET" && req.method !== "HEAD") return next();
				const url = req.url ?? "";
				if (!url.startsWith("/@fs/")) return next();
				let file: string;
				try {
					file = decodeURIComponent(
						new URL(url, "http://localhost").pathname.slice(5),
					);
				} catch {
					return next();
				}
				file = path.resolve(file.replace(/^\/([a-zA-Z]:)/, "$1"));
				if (!isFileServingAllowed(server.config, file.replaceAll("\\", "/"))) {
					res.statusCode = 403;
					res.end();
					return;
				}
				if (
					path.extname(file).toLowerCase() !== ".wasm" ||
					!isWithinAssetRoot(file, assetRoots)
				)
					return next();
				void stat(file)
					.then((info) => {
						if (!info.isFile()) return next();
						res.setHeader("Content-Type", "application/wasm");
						res.setHeader("Content-Length", info.size);
						res.setHeader("Cache-Control", "no-cache");
						if (req.method === "HEAD") return res.end();
						createReadStream(file).on("error", next).pipe(res);
					})
					.catch(next);
			});
		},
	};
}
