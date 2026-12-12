import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin, ViteDevServer } from "vite";

/**
 * onnxruntime-web loads its WASM glue via dynamic `import("/ort/*.mjs")`.
 * In dev, Vite's import-analysis rewrites that to
 * `import("/ort/*.mjs?import")`, and Vite refuses to serve public-dir files
 * through its module pipeline (500: "should not be imported from source
 * code"). This middleware serves `/ort/**` directly from the shared
 * `apps/web/public/ort` staging directory before Vite's internal
 * middlewares run, ignoring the `?import` query entirely. Production builds
 * are unaffected: public files are copied as-is and never carry `?import`.
 */
export function ortWasmPlugin(): Plugin {
	return {
		name: "ort-wasm-dev-serve",
		configureServer(server: ViteDevServer) {
			const ortDir = path.join(server.config.publicDir, "ort");
			server.middlewares.use("/ort", (req, res, next) => {
				void serveOrtFile(ortDir, req, res, next);
			});
		},
	};
}

const MIME_BY_EXTENSION: Record<string, string> = {
	".mjs": "text/javascript; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".wasm": "application/wasm",
};

async function serveOrtFile(
	ortDir: string,
	req: IncomingMessage,
	res: ServerResponse,
	next: (err?: unknown) => void,
): Promise<void> {
	if (req.method !== "GET" && req.method !== "HEAD") {
		res.statusCode = 405;
		res.end("Method not allowed");
		return;
	}

	// Ignore every query parameter (not just ?import) — these are runtime
	// asset fetches, never Vite module requests.
	let name: string;
	try {
		name = new URL(req.url ?? "/", "http://localhost").pathname.replace(
			/^\/+/,
			"",
		);
	} catch {
		next();
		return;
	}
	// Flat directory of ort-wasm-simd-threaded* variants staged by
	// scripts/stage-ort-wasm.mjs. Reject anything that is not a plain
	// file name to keep path traversal out.
	if (!/^[\w.-]+$/.test(name) || !path.extname(name)) {
		res.statusCode = 404;
		res.end("Not found");
		return;
	}

	const contentType = MIME_BY_EXTENSION[path.extname(name)];
	if (!contentType) {
		res.statusCode = 404;
		res.end("Not found");
		return;
	}

	const file = path.join(ortDir, name);
	let size: number;
	try {
		size = (await stat(file)).size;
	} catch {
		res.statusCode = 404;
		res.end("Not found");
		return;
	}

	res.statusCode = 200;
	res.setHeader("Content-Type", contentType);
	res.setHeader("Content-Length", size);
	res.setHeader("Cache-Control", "no-cache");
	if (req.method === "HEAD") {
		res.end();
		return;
	}
	createReadStream(file).pipe(res);
}
